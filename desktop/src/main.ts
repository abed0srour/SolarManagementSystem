import { ChildProcess, spawn } from 'child_process';
import { app, BrowserWindow, dialog } from 'electron';
import { join } from 'path';
import { PostgresManager } from './postgres-manager';

/**
 * Phase 0 shell. Starts the bundled Postgres, applies the schema, starts the
 * NestJS backend in desktop mode against it, and opens the UI. Sync itself runs
 * in the backend (/api/sync/*); this process only supervises and guards quitting.
 *
 * NOT YET RUN: Electron is not installed in this repo's tooling yet. See README.
 */
const BACKEND_PORT = Number(process.env.DESKTOP_BACKEND_PORT ?? 4010);
const PG_PORT = Number(process.env.DESKTOP_PG_PORT ?? 54329);
const FRONTEND_URL = process.env.DESKTOP_FRONTEND_URL ?? 'http://localhost:3000';
const ROOT = join(__dirname, '..', '..');

let pg: PostgresManager;
let backend: ChildProcess | null = null;
let quitting = false;

async function boot() {
  pg = new PostgresManager(
    process.env.DESKTOP_PG_BIN ?? join(ROOT, 'desktop', 'pgsql', 'bin'),
    join(app.getPath('userData'), 'pgdata'),
    PG_PORT,
  );
  await pg.start();
  await pg.migrate({ desktopSql: join(ROOT, 'desktop', 'sql'), supabaseMigrations: join(ROOT, 'supabase', 'migrations') });

  backend = spawn(process.execPath, [join(ROOT, 'backend', 'dist', 'main.js')], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DESKTOP_MODE: '1',
      PORT: String(BACKEND_PORT),
      DATABASE_URL: pg.url,
      DIRECT_URL: pg.url,
      // Where "Sync" pushes to; set by the installer / user settings.
      SYNC_CLOUD_URL: process.env.SYNC_CLOUD_URL ?? '',
    },
    stdio: 'inherit',
  });

  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    webPreferences: { preload: join(__dirname, 'preload.js'), contextIsolation: true },
  });
  await win.loadURL(FRONTEND_URL);
}

/** Never let someone close the app with unsent work without being told. */
async function pendingCount(): Promise<number> {
  try {
    const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/sync/status`, { signal: AbortSignal.timeout(3000) });
    return res.ok ? ((await res.json()) as { pending: number }).pending : 0;
  } catch {
    return 0;
  }
}

app.on('before-quit', async (e) => {
  if (quitting) return;
  e.preventDefault();
  const pending = await pendingCount();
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
  backend?.kill();
  pg?.stop();
  app.quit();
});

app.whenReady().then(boot).catch((err) => {
  dialog.showErrorBox('Could not start', String(err?.message ?? err));
  app.exit(1);
});
