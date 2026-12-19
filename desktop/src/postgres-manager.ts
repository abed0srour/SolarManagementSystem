import { ChildProcess, execFileSync, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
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
        { stdio: 'ignore' },
      );
    } else {
      this.password = readFileSync(secretFile, 'utf8').trim();
    }

    const log = openSync(join(this.dataDir, 'server.log'), 'a');
    // Listens on loopback only: nothing on the network can reach the local copy.
    this.proc = spawn(join(this.binDir, 'postgres'), ['-D', this.dataDir, '-p', String(this.port), '-c', 'listen_addresses=127.0.0.1'], {
      stdio: ['ignore', log, log],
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
   * Apply, in order and once each: the auth stub, then every supabase/migrations
   * file (the schema source of truth), then the sync infrastructure and triggers.
   */
  async migrate(sqlDirs: { desktopSql: string; supabaseMigrations: string }) {
    const files = [
      ...readdirSync(sqlDirs.desktopSql).filter((f) => /^000_/.test(f)).sort().map((f) => join(sqlDirs.desktopSql, f)),
      ...readdirSync(sqlDirs.supabaseMigrations).filter((f) => f.endsWith('.sql')).sort().map((f) => join(sqlDirs.supabaseMigrations, f)),
      ...readdirSync(sqlDirs.desktopSql).filter((f) => /^00[1-9]_/.test(f)).sort().map((f) => join(sqlDirs.desktopSql, f)),
    ];
    const c = new Client({ connectionString: this.url });
    await c.connect();
    try {
      await c.query(`CREATE TABLE IF NOT EXISTS desktop_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      for (const file of files) {
        const name = file.split(/[\\/]/).slice(-2).join('/');
        if ((await c.query('SELECT 1 FROM desktop_migrations WHERE name = $1', [name])).rowCount) continue;
        await c.query('BEGIN');
        try {
          await c.query(readFileSync(file, 'utf8'));
          await c.query('INSERT INTO desktop_migrations (name) VALUES ($1)', [name]);
          await c.query('COMMIT');
        } catch (e) {
          await c.query('ROLLBACK');
          throw new Error(`Migration ${name} failed: ${(e as Error).message}`);
        }
      }
    } finally {
      await c.end();
    }
  }

  stop() {
    try {
      execFileSync(join(this.binDir, 'pg_ctl'), ['-D', this.dataDir, '-m', 'fast', 'stop'], { stdio: 'ignore' });
    } catch {
      this.proc?.kill();
    }
    this.proc = null;
  }
}
