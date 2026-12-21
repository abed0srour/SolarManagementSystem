import { ChildProcess, execFileSync, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { applyMigrations, collectMigrations } from './migrations';
import { Client } from 'pg';

/**
 * Owns the bundled Postgres 17: first-run initdb, start/stop, and applying the
 * same SQL the cloud is built from. Phase 0: the password sits in a file next to
 * the data directory, readable only by the current Windows user; Phase 2 moves
 * it into Electron `safeStorage`. Disk encryption is BitLocker's job (decided).
 */
export class PostgresManager {
  private proc: ChildProcess | null = null;
  private password = '';

  constructor(
    private readonly binDir: string,
    private readonly dataDir: string,
    readonly port: number,
  ) {}

  get url() {
    return `postgresql://postgres:${encodeURIComponent(this.password)}@127.0.0.1:${this.port}/solar_store`;
  }

  async start() {
    mkdirSync(this.dataDir, { recursive: true });
    const secretFile = this.dataDir + '.secret';
    if (!existsSync(join(this.dataDir, 'PG_VERSION'))) {
      this.password = randomBytes(24).toString('hex');
      writeFileSync(secretFile, this.password, { mode: 0o600 });
      execFileSync(
        join(this.binDir, 'initdb'),
        ['-D', this.dataDir, '-U', 'postgres', '-E', 'UTF8', '--auth=scram-sha-256', `--pwfile=${secretFile}`],
        { stdio: 'ignore', windowsHide: true },
      );
    } else {
      this.password = readFileSync(secretFile, 'utf8').trim();
    }

    const log = openSync(join(this.dataDir, 'server.log'), 'a');
    // Listens on loopback only: nothing on the network can reach the local copy.
    this.proc = spawn(join(this.binDir, 'postgres'), ['-D', this.dataDir, '-p', String(this.port), '-c', 'listen_addresses=127.0.0.1'], {
      stdio: ['ignore', log, log], windowsHide: true,
    });
    closeSync(log);
    await this.waitReady();
    await this.ensureDatabase();
  }

  /** Crash recovery can take a while after a power cut, so wait generously. */
  private async waitReady(timeoutMs = 90_000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      try {
        const c = new Client({ connectionString: this.url.replace('/solar_store', '/postgres') });
        await c.connect();
        await c.end();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    throw new Error('Local database did not start');
  }

  private async ensureDatabase() {
    const c = new Client({ connectionString: this.url.replace('/solar_store', '/postgres') });
    await c.connect();
    try {
      const has = await c.query(`SELECT 1 FROM pg_database WHERE datname = 'solar_store'`);
      if (!has.rowCount) await c.query('CREATE DATABASE solar_store');
    } finally {
      await c.end();
    }
  }

  /**
   * Bring the database up to date (see migrations.ts). Before the first change to a database that already holds
   * data, a full backup is written next to the data folder (the last 3 are kept), so a bad update can be undone.
   */
  async migrate(sqlDirs: { desktopSql: string; supabaseMigrations: string }, log?: (line: string) => void) {
    const files = collectMigrations(sqlDirs);
    const c = new Client({ connectionString: this.url });
    await c.connect();
    try {
      return await applyMigrations(c, files, { log, beforeApply: () => this.backup(log) });
    } finally {
      await c.end();
    }
  }

  /** pg_dump into <app data>/backups, keeping the newest 3. A failed backup stops the update: data comes first. */
  private async backup(log?: (line: string) => void) {
    const dir = join(dirname(this.dataDir), 'backups');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `pre-update-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`);
    try {
      execFileSync(join(this.binDir, 'pg_dump'), ['-Fc', '-h', '127.0.0.1', '-p', String(this.port), '-U', 'postgres', '-d', 'solar_store', '-f', file], {
        stdio: 'ignore', windowsHide: true,
        env: { ...process.env, PGPASSWORD: this.password },
      });
    } catch (e) {
      throw new Error(`Could not back up the database before updating it, so the update was not started: ${(e as Error).message}`);
    }
    const old = readdirSync(dir).filter((f) => /^pre-update-.*\.dump$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 3))) rmSync(join(dir, f), { force: true });
    log?.(`backup written: ${file}`);
  }

  stop() {
    try {
      execFileSync(join(this.binDir, 'pg_ctl'), ['-D', this.dataDir, '-m', 'fast', 'stop'], { stdio: 'ignore', windowsHide: true });
    } catch {
      this.proc?.kill();
    }
    this.proc = null;
  }
}
