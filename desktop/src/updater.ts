import type { EventEmitter } from 'events';

/**
 * Auto-update (electron-updater), opt-in and never fatal.
 *
 * - Off unless the app is installed (packaged) AND `AUTO_UPDATE` is switched on in desktop-config.json. A dev run
 *   or a copy nobody enabled never contacts the update server.
 * - Checks a little after launch (the app is already usable), every few hours after that, and on demand from
 *   Settings. Each new version pops up once per run.
 * - Nothing downloads or installs by itself: the user is asked first, twice (download, then restart).
 * - Offline, unsigned, a missing release, a bad feed: all end as one log line. The app keeps working.
 * - Installing restarts the app through the normal quit path, so the unsent-changes warning still applies and the
 *   local database is backed up before any schema change on the next start.
 */
export type UpdaterLike = EventEmitter & {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  setFeedURL(options: { provider: 'generic'; url: string }): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
};

export type UpdaterDeps = {
  updater: UpdaterLike;
  isPackaged: boolean;
  enabled: boolean;
  /** Overrides the GitHub Releases feed baked in at build time (e.g. a plain web folder or a USB-style share). */
  feedUrl?: string;
  /** Ask the person. Resolves true for the first button. */
  ask: (message: string, detail: string, yes: string, no: string) => Promise<boolean>;
  log: (line: string) => void;
  /** Close the app's own processes first. Resolves false when the person chose to keep working. */
  beforeInstall?: () => Promise<boolean>;
  delayMs?: number;
  /** How often an app left open looks again. */
  everyMs?: number;
  /** Told of every change, for the Settings screen. */
  onState?: (state: UpdateState) => void;
};

export type UpdateState = {
  status: 'off' | 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'error';
  /** The newer version, once one has been found. */
  version?: string;
  percent?: number;
};

export type UpdaterHandle = {
  active: boolean;
  state: () => UpdateState;
  /** `asked` means a person pressed the button: the screen shows the answer, so no pop-up. */
  check: (asked?: boolean) => Promise<void>;
  download: () => Promise<void>;
  install: () => void;
  stop: () => void;
};

export function setupUpdater(d: UpdaterDeps): UpdaterHandle {
  const off: UpdaterHandle = { active: false, state: () => ({ status: 'off' }), check: async () => {}, download: async () => {}, install: () => {}, stop: () => {} };
  if (!d.isPackaged) return off;
  if (!d.enabled) {
    d.log('auto-update is off (set AUTO_UPDATE to 1 in desktop-config.json to turn it on)');
    return off;
  }
  const u = d.updater;
  u.autoDownload = false;
  u.autoInstallOnAppQuit = false;
  u.allowPrerelease = false;
  if (d.feedUrl) u.setFeedURL({ provider: 'generic', url: d.feedUrl });

  let state: UpdateState = { status: 'idle' };
  const set = (next: UpdateState) => {
    state = next;
    d.onState?.(state);
  };
  let busy = false;
  let manual = false; // the person is on the Settings screen: no pop-ups over it
  let offered = ''; // the version already offered in a pop-up this run
  const failed = (line: string) => {
    d.log(line);
    busy = false;
    set({ status: 'error', version: state.version });
  };
  const safe = (what: string, fn: () => Promise<unknown>) =>
    fn().catch((e: unknown) => failed(`auto-update: ${what} failed: ${(e as Error)?.message ?? e}`));

  const download = async () => {
    if (state.status === 'downloading' || state.status === 'ready' || !state.version) return;
    busy = true;
    set({ status: 'downloading', version: state.version, percent: 0 });
    await safe('download', () => u.downloadUpdate());
  };

  const install = async () => {
    if (d.beforeInstall && !(await d.beforeInstall())) return;
    u.quitAndInstall();
  };

  u.on('error', (e: Error) => failed(`auto-update: ${e?.message ?? e}`));
  u.on('update-not-available', () => {
    d.log('auto-update: up to date');
    busy = false;
    set({ status: 'up-to-date' });
  });
  u.on('update-available', (info: { version?: string }) => {
    const version = info?.version ?? 'new';
    set({ status: 'available', version });
    if (manual || offered === version) {
      busy = false;
      return;
    }
    offered = version;
    void safe('prompt', async () => {
      const yes = await d.ask(`Version ${version} is available`, 'Download it now? You can keep working while it downloads. Your data stays on this computer and is backed up before any update.', 'Download', 'Not now');
      busy = false;
      if (yes) await download();
    });
  });
  u.on('download-progress', (p: { percent?: number }) => set({ status: 'downloading', version: state.version, percent: Math.round(p?.percent ?? 0) }));
  u.on('update-downloaded', (info: { version?: string }) => {
    const version = info?.version ?? state.version ?? 'new';
    busy = false;
    set({ status: 'ready', version });
    if (manual) return;
    void safe('install prompt', async () => {
      const yes = await d.ask(`Version ${version} is ready`, 'Restart now to install it? Any unsent changes stay safe and sync later.', 'Restart and install', 'Later');
      if (yes) await install();
    });
  });

  const check = async (asked = false) => {
    manual = asked;
    // A downloaded update is waiting to be installed: nothing more to look for.
    if (busy || state.status === 'downloading' || state.status === 'ready') return;
    busy = true;
    set({ status: 'checking' });
    await safe('check', () => u.checkForUpdates());
  };
  const timer = setTimeout(() => void check(), d.delayMs ?? 30_000);
  const again = setInterval(() => void check(), d.everyMs ?? 4 * 60 * 60 * 1000);
  timer.unref?.();
  again.unref?.();
  return {
    active: true,
    state: () => state,
    check,
    download: () => {
      manual = true;
      return download();
    },
    install: () => {
      if (state.status === 'ready') void safe('install', install);
    },
    stop: () => {
      clearTimeout(timer);
      clearInterval(again);
    },
  };
}
