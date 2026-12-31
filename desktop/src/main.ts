import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync } from 'fs';
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { join } from 'path';
import { DesktopConfig, loadConfig } from './config';
import { PostgresManager } from './postgres-manager';
import { Supervisor, SupervisorStatus } from './supervisor';
import { loadOrCreateVaultKey } from './vault-key';
import { setupUpdater, UpdaterHandle, UpdaterLike } from './updater';

/**
 * The desktop shell. It starts the bundled Postgres, applies the schema, starts the NestJS backend in desktop
 * mode against it (and keeps it alive), opens the UI, and guards quitting. Sync itself runs in the backend.
 *
 * Secrets: the vault key is unwrapped from Windows secure storage (DPAPI) and handed to the backend through its
 * environment only. It is never written to a log, a file in plain text, or the renderer.
 */
// Installed: files sit in the resources folder, laid out like the repo (backend/dist, desktop/pgsql, ...).
const ROOT = app.isPackaged ? process.resourcesPath : join(__dirname, '..', '..');

let cfg: DesktopConfig;
let pg: PostgresManager;
let backend: Supervisor;
let frontend: Supervisor | null = null;
let win: BrowserWindow | null = null;
let updates: UpdaterHandle | null = null;
let quitting = false;
let asking = false; // the unsent-changes warning is on screen
let controlToken = '';

function log(line: string) {
  console.log(`[desktop] ${line}`);
  // A packaged app has no console: keep the shell's own notes (restarts, migrations, updates) in a file too.
  try {
    appendFileSync(join(app.getPath('userData'), 'desktop.log'), `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging must never break the app */
  }
}

// One copy per Windows user: a second would fight over the same ports and data folder.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Never exit silently: this looks exactly like "the app does not open". It also happens when the previous copy is
  // still closing (stopping the database can take a while), so say so.
  try {
    appendFileSync(join(app.getPath('userData'), 'desktop.log'), `${new Date().toISOString()} another copy holds the lock; this one exits\n`);
  } catch {
    /* ignore */
  }
  dialog.showErrorBox('Solar Store is already running', 'Another copy is open or still closing (closing can take up to a minute). Look for it in the taskbar or system tray, or wait a moment and open it again.');
  app.exit(0);
}
app.on('second-instance', () => {
  const w = win ?? splash;
  if (w) {
    if (w.isMinimized()) w.restore();
    w.focus();
  }
});

/** Shown at once so a slow first start (database setup) never looks like nothing happened. */
let splash: BrowserWindow | null = null;
function showSplash() {
  splash = new BrowserWindow({ width: 420, height: 220, frame: false, resizable: false, alwaysOnTop: true, webPreferences: { sandbox: true } });
  const html = '<body style="margin:0;font-family:Segoe UI,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;background:#111827;color:#f9fafb"><div style="font-size:22px;font-weight:600">Solar Store</div><div style="margin-top:10px;font-size:14px;opacity:.8">Starting the local server&hellip;</div></body>';
  void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  splash.on('closed', () => (splash = null));
}

/** Any HTTP answer (even 404 or 401) means the backend is up and listening. */
async function backendReady(port: number, timeoutMs = 90_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/sync/pending`, { signal: AbortSignal.timeout(2000) });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error('The local server did not start');
}

function startBackend(vaultKey: string) {
  const out = openSync(join(app.getPath('userData'), 'backend.log'), 'a');
  // Uploads are written relative to the working folder; the install folder may be read-only, so use app data.
  const cwd = join(app.getPath('userData'), 'files');
  mkdirSync(cwd, { recursive: true });
  try {
    return spawn(process.execPath, [join(ROOT, 'backend', 'dist', 'src', 'main.js')], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DESKTOP_MODE: '1',
        PORT: String(cfg.backendPort),
        DATABASE_URL: pg.url,
        DIRECT_URL: pg.url,
        SYNC_CLOUD_URL: cfg.syncCloudUrl,
        SUPABASE_URL: cfg.supabaseUrl,
        SUPABASE_ANON_KEY: cfg.supabaseAnonKey,
        DESKTOP_VAULT_KEY: vaultKey,
        DESKTOP_CONTROL_TOKEN: controlToken,
      },
      // The fourth channel is IPC: when this process ends, the backend sees it drop and closes itself.
      stdio: ['ignore', out, out, 'ipc'],
      cwd,
      windowsHide: true,
    });
  } finally {
    closeSync(out);
  }
}

/** The UI server is a Next.js standalone build made by desktop/scripts/build-frontend.mjs. */
function startFrontend() {
  const server = join(ROOT, 'desktop', 'app', 'frontend', 'server.js');
  if (!existsSync(server)) throw new Error('The built UI is missing. Run: node desktop/scripts/build-frontend.mjs');
  const out = openSync(join(app.getPath('userData'), 'frontend.log'), 'a');
  try {
    return spawn(process.execPath, [join(__dirname, 'serve-frontend.js')], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DESKTOP_FRONTEND_SERVER: server,
        PORT: String(cfg.frontendPort),
        HOSTNAME: '127.0.0.1', // loopback only
      },
      stdio: ['ignore', out, out, 'ipc'],
      windowsHide: true,
    });
  } finally {
    closeSync(out);
  }
}

/** Any HTTP answer (a redirect to sign-in counts) means the UI server is up. */
async function frontendReady(port: number, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error('The app screen did not start');
}

function pushStatus(s: SupervisorStatus) {
  win?.webContents.send('desktop:backend-status', s);
}

async function boot() {
  if (!gotLock) return;
  showSplash();
  const userData = app.getPath('userData');
  cfg = loadConfig(userData, process.env, app.isPackaged ? process.resourcesPath : undefined);
  if (cfg.missing.length) log(`not set (offline sign-in and Sync need them): ${cfg.missing.join(', ')}`);

  const vault = loadOrCreateVaultKey(userData, safeStorage);
  if (vault.replacedUnreadable) log('the offline sign-in key could not be read and was replaced; sign in online once to set offline sign-in up again');
  controlToken = randomBytes(24).toString('hex');

  pg = new PostgresManager(process.env.DESKTOP_PG_BIN ?? join(ROOT, 'desktop', 'pgsql', 'bin'), join(userData, 'pgdata'), cfg.pgPort);
  await pg.start(log);
  await pg.migrate({ desktopSql: join(ROOT, 'desktop', 'sql'), supabaseMigrations: join(ROOT, 'supabase', 'migrations') }, log);

  backend = new Supervisor({
    name: 'backend',
    start: () => startBackend(vault.key),
    ready: () => backendReady(cfg.backendPort),
    onStatus: (s) => {
      pushStatus(s);
      if (s.state === 'failed' && !quitting) void offerRestart('local server', backend, s);
    },
    log,
  });
  await backend.start();

  if (cfg.serveFrontend) {
    frontend = new Supervisor({
      name: 'frontend',
      start: startFrontend,
      ready: () => frontendReady(cfg.frontendPort),
      onStatus: (s) => {
        if (s.state === 'failed' && !quitting) void offerRestart('app screen server', frontend!, s);
      },
      log,
    });
    await frontend.start();
  }

  ipcMain.handle('desktop:backend-status', () => backend.status());
  // The Settings screen's update card. Registered before the window loads; the updater itself starts after.
  const updateInfo = () => ({ current: app.getVersion(), ...(updates?.state() ?? { status: 'off' }) });
  ipcMain.handle('desktop:update-state', () => updateInfo());
  ipcMain.handle('desktop:update-check', async () => {
    await updates?.check(true);
    return updateInfo();
  });
  ipcMain.handle('desktop:update-download', () => {
    void updates?.download(); // progress arrives as events
    return updateInfo();
  });
  ipcMain.handle('desktop:update-install', () => updates?.install());
  ipcMain.handle('desktop:backend-restart', async () => {
    await backend.restart();
    return backend.status();
  });

  win = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: { preload: join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // The page has a bridge to this app, so it may only ever show our own UI.
  const home = new URL(cfg.frontendUrl);
  const loopback = (h: string) => h === 'localhost' || h === '127.0.0.1';
  const isOurs = (u: URL) => u.protocol === home.protocol && u.port === home.port && (u.hostname === home.hostname || (loopback(u.hostname) && loopback(home.hostname)));
  win.webContents.on('will-navigate', (e, url) => {
    if (!isOurs(new URL(url))) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  // Ask before the window goes, not after: "Keep working" must still have a window to work in.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    app.quit();
  });
  win.on('closed', () => (win = null));
  await win.loadURL(cfg.frontendUrl);
  splash?.close();

  // Last, and never fatal: the app is already usable by now.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { autoUpdater } = require('electron-updater') as { autoUpdater: UpdaterLike };
    updates = setupUpdater({
      onState: (s) => win?.webContents.send('desktop:update-state', { current: app.getVersion(), ...s }),
      updater: autoUpdater,
      isPackaged: app.isPackaged,
      enabled: cfg.autoUpdate,
      feedUrl: cfg.updateFeedUrl,
      log,
      ask: async (message, detail, yes, no) => (await dialog.showMessageBox({ type: 'info', buttons: [yes, no], defaultId: 0, cancelId: 1, message, detail })).response === 0,
    });
  } catch (e) {
    log(`auto-update could not start: ${(e as Error).message}`);
  }
}

async function offerRestart(what: string, sup: Supervisor, s: SupervisorStatus) {
  const { response } = await dialog.showMessageBox({
    type: 'error',
    buttons: ['Try again', 'Close'],
    defaultId: 0,
    cancelId: 1,
    message: `The ${what} keeps stopping`,
    detail: `Your data is safe on this computer. Last stop: ${s.lastExit ?? 'unknown'}. Details are in the .log files in the app data folder.`,
  });
  if (response === 0) await sup.restart().catch((e) => dialog.showErrorBox('Could not restart', String(e?.message ?? e)));
  else app.quit();
}

/** Never let someone close the app with unsent work without being told. Unknown counts as none (never blocks quitting). */
async function pendingCount(): Promise<number> {
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.backendPort}/api/sync/pending`, {
      headers: { 'x-desktop-control': controlToken },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return 0;
    // The API wraps every reply as { success, data }.
    const body = (await res.json()) as { data?: { pending?: number } };
    return body.data?.pending ?? 0;
  } catch {
    return 0;
  }
}

app.on('before-quit', async (e) => {
  if (quitting) return;
  e.preventDefault();
  if (asking) return;
  asking = true;
  const pending = backend ? await pendingCount() : 0;
  if (pending > 0) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Keep working', 'Quit anyway'],
      defaultId: 0,
      cancelId: 0,
      message: `${pending} change${pending === 1 ? '' : 's'} not synced yet`,
      detail: 'They are safe on this computer and will sync next time you are online. Quit anyway?',
    });
    if (response === 0) {
      asking = false;
      return;
    }
  }
  quitting = true;
  try {
    await frontend?.stop(); // screen server first, then the backend, so nothing is mid-write when the database goes
    await backend?.stop();
  } finally {
    try {
      pg?.stop();
    } finally {
      app.quit();
    }
  }
});

app.on('window-all-closed', () => app.quit());

app.whenReady().then(boot).catch(async (err) => {
  log(`startup failed: ${String(err?.message ?? err)}`);
  splash?.close();
  dialog.showErrorBox('Could not start', String(err?.message ?? err));
  quitting = true;
  try {
    await frontend?.stop();
    await backend?.stop();
    pg?.stop();
  } finally {
    app.exit(1);
  }
});
