import type { EventEmitter } from 'events';

/**
 * Auto-update (electron-updater), opt-in and never fatal.
 *
 * - Off unless the app is installed (packaged) AND `AUTO_UPDATE` is switched on in desktop-config.json. A dev run
 *   or a copy nobody enabled never contacts the update server.
 * - Checks once, a little after launch (the app is already usable), and only when asked again from the code.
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
  delayMs?: number;
};

export type UpdaterHandle = { active: boolean; check: () => Promise<void>; stop: () => void };

export function setupUpdater(d: UpdaterDeps): UpdaterHandle {
  const off: UpdaterHandle = { active: false, check: async () => {}, stop: () => {} };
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

  let busy = false;
  const safe = (what: string, fn: () => Promise<unknown>) =>
    fn().catch((e: unknown) => {
      d.log(`auto-update: ${what} failed: ${(e as Error)?.message ?? e}`);
      busy = false;
    });

  u.on('error', (e: Error) => {
    d.log(`auto-update: ${e?.message ?? e}`);
    busy = false;
  });
  u.on('update-not-available', () => {
    d.log('auto-update: up to date');
    busy = false;
  });
  u.on('update-available', (info: { version?: string }) => {
    void safe('prompt', async () => {
      const yes = await d.ask(`Version ${info?.version ?? 'new'} is available`, 'Download it now? You can keep working while it downloads. Your data stays on this computer and is backed up before any update.', 'Download', 'Not now');
      if (!yes) {
        busy = false;
        return;
      }
      await u.downloadUpdate();
    });
  });
  u.on('update-downloaded', (info: { version?: string }) => {
    void safe('install prompt', async () => {
      const yes = await d.ask(`Version ${info?.version ?? 'new'} is ready`, 'Restart now to install it? Any unsent changes stay safe and sync later.', 'Restart and install', 'Later');
      busy = false;
      if (yes) u.quitAndInstall();
    });
  });

  const check = async () => {
    if (busy) return;
    busy = true;
    await safe('check', () => u.checkForUpdates());
  };
  const timer = setTimeout(() => void check(), d.delayMs ?? 30_000);
  timer.unref?.();
  return { active: true, check, stop: () => clearTimeout(timer) };
}
