import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync } from 'fs';
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { join } from 'path';
import { DesktopConfig, loadConfig } from './config';
import { portTaken, PostgresManager } from './postgres-manager';
import { listening, Supervisor, SupervisorStatus } from './supervisor';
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
let closedForInstall = false;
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

/**
 * The UI is built to call a fixed port, so another program on it cannot be worked around: say so. A copy
 * that was just closed can still be letting go of the port, so give it a moment.
 */
async function requireFreePort(port: number, timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  while (await portTaken(port)) {
    if (Date.now() > until) throw new Error(`Port ${port} is being used by another program. Close that program, then open Solar Store again.`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The addresses the app's window can be at: loopback goes by two names. */
function ownOrigins() {
  const { origin } = new URL(cfg.frontendUrl);
  return [...new Set([origin, origin.replace('//localhost', '//127.0.0.1'), origin.replace('//127.0.0.1', '//localhost')])].join(',');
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
        // Only the app's own screen may call the local server from a browser.
        CORS_ORIGINS: ownOrigins(),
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

  await requireFreePort(cfg.backendPort);
  if (cfg.serveFrontend) await requireFreePort(cfg.frontendPort);

  backend = new Supervisor({
    name: 'backend',
    start: () => startBackend(vault.key),
    ready: (child) => listening(child, 'The local server', 90_000),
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
      ready: (child) => listening(child, 'The app screen', 60_000),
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
  // Without this a page that warns about leaving just silently refuses to reload.
  win.webContents.on('will-prevent-unload', (e) => {
    // Here preventDefault means "leave anyway". Quitting has already asked.
    const leave =
      quitting ||
      dialog.showMessageBoxSync(win!, {
        type: 'warning',
        buttons: ['Stay', 'Leave'],
        defaultId: 0,
        cancelId: 0,
        message: 'Leave this page?',
        detail: 'What you have not saved will be lost.',
      }) === 1;
    if (leave) e.preventDefault();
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
      onState: (s) => {
        // The installer could not be started after everything was closed for it: open the app again.
        if (s.status === 'error' && closedForInstall) {
          app.relaunch();
          app.quit();
          return;
        }
        win?.webContents.send('desktop:update-state', { current: app.getVersion(), ...s });
      },
      beforeInstall: closeForInstall,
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

/** Scans still on screen are lost when the window goes. The page says whether it holds any. */
async function confirmScans(): Promise<boolean> {
  if (!win) return true;
  const holding = await Promise.race([
    win.webContents.executeJavaScript('window.__unsentScans === true').catch(() => false),
    new Promise<boolean>((done) => setTimeout(() => done(false), 3000)),
  ]);
  if (holding !== true) return true;
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Keep working', 'Quit anyway'],
    defaultId: 0,
    cancelId: 0,
    message: 'Scans not saved yet',
    detail: 'What you scanned or counted on this screen will be lost. Quit anyway?',
  });
  return response === 1;
}

/** Resolves true when it is fine to close: nothing is unsent, or the person chose to close anyway. */
async function confirmUnsent(): Promise<boolean> {
  if (!(await confirmScans())) return false;
  const pending = backend ? await pendingCount() : 0;
  if (pending === 0) return true;
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Keep working', 'Quit anyway'],
    defaultId: 0,
    cancelId: 0,
    message: `${pending} change${pending === 1 ? '' : 's'} not synced yet`,
    detail: 'They are safe on this computer and will sync next time you are online. Quit anyway?',
  });
  return response === 1;
}

async function stopServers() {
  try {
    await frontend?.stop(); // screen server first, then the backend, so nothing is mid-write when the database goes
    await backend?.stop();
  } finally {
    pg?.stop();
  }
}

/**
 * Before an update is installed. The installer replaces the database program's files, so everything has
 * to be stopped BEFORE it starts, and "Keep working" has to mean that it never starts.
 */
async function closeForInstall(): Promise<boolean> {
  if (asking || quitting) return false;
  asking = true;
  if (!(await confirmUnsent())) {
    asking = false;
    return false;
  }
  quitting = true;
  closedForInstall = true;
  await stopServers().catch((e: Error) => log(`could not stop cleanly before the update: ${e.message}`));
  return true;
}

app.on('before-quit', async (e) => {
  if (quitting) return;
  e.preventDefault();
  if (asking) return;
  asking = true;
  if (!(await confirmUnsent())) {
    asking = false;
    return;
  }
  quitting = true;
  try {
    await stopServers();
  } finally {
    app.quit();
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
