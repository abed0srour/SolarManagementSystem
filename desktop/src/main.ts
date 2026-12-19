import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { closeSync, openSync } from 'fs';
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { join } from 'path';
import { DesktopConfig, loadConfig } from './config';
import { PostgresManager } from './postgres-manager';
import { Supervisor, SupervisorStatus } from './supervisor';
import { loadOrCreateVaultKey } from './vault-key';

/**
 * The desktop shell. It starts the bundled Postgres, applies the schema, starts the NestJS backend in desktop
 * mode against it (and keeps it alive), opens the UI, and guards quitting. Sync itself runs in the backend.
 *
 * Secrets: the vault key is unwrapped from Windows secure storage (DPAPI) and handed to the backend through its
 * environment only. It is never written to a log, a file in plain text, or the renderer.
 */
const ROOT = join(__dirname, '..', '..');

let cfg: DesktopConfig;
let pg: PostgresManager;
let backend: Supervisor;
let win: BrowserWindow | null = null;
let quitting = false;
let controlToken = '';

function log(line: string) {
  console.log(`[desktop] ${line}`);
}

// One copy per Windows user: a second would fight over the same ports and data folder.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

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
  try {
    return spawn(process.execPath, [join(ROOT, 'backend', 'dist', 'main.js')], {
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
  const userData = app.getPath('userData');
  cfg = loadConfig(userData, process.env);
  if (cfg.missing.length) log(`not set (offline sign-in and Sync need them): ${cfg.missing.join(', ')}`);

  const vault = loadOrCreateVaultKey(userData, safeStorage);
  if (vault.replacedUnreadable) log('the offline sign-in key could not be read and was replaced; sign in online once to set offline sign-in up again');
  controlToken = randomBytes(24).toString('hex');

  pg = new PostgresManager(process.env.DESKTOP_PG_BIN ?? join(ROOT, 'desktop', 'pgsql', 'bin'), join(userData, 'pgdata'), cfg.pgPort);
  await pg.start();
  await pg.migrate({ desktopSql: join(ROOT, 'desktop', 'sql'), supabaseMigrations: join(ROOT, 'supabase', 'migrations') });

  backend = new Supervisor({
    name: 'backend',
    start: () => startBackend(vault.key),
    ready: () => backendReady(cfg.backendPort),
    onStatus: (s) => {
      pushStatus(s);
      if (s.state === 'failed' && !quitting) void offerRestart(s);
    },
    log,
  });
  await backend.start();

  ipcMain.handle('desktop:backend-status', () => backend.status());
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
  const ours = new URL(cfg.frontendUrl).origin;
  win.webContents.on('will-navigate', (e, url) => {
    if (new URL(url).origin !== ours) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('closed', () => (win = null));
  await win.loadURL(cfg.frontendUrl);
}

async function offerRestart(s: SupervisorStatus) {
  const { response } = await dialog.showMessageBox({
    type: 'error',
    buttons: ['Try again', 'Close'],
    defaultId: 0,
    cancelId: 1,
    message: 'The local server keeps stopping',
    detail: `Your data is safe on this computer. Last stop: ${s.lastExit ?? 'unknown'}. Details are in backend.log in the app data folder.`,
  });
  if (response === 0) await backend.restart().catch((e) => dialog.showErrorBox('Could not restart', String(e?.message ?? e)));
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
    if (response === 0) return;
  }
  quitting = true;
  try {
    await backend?.stop(); // backend first, so it is not mid-write when the database goes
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
  dialog.showErrorBox('Could not start', String(err?.message ?? err));
  quitting = true;
  try {
    await backend?.stop();
    pg?.stop();
  } finally {
    app.exit(1);
  }
});
