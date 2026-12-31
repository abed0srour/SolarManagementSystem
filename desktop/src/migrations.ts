import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/**
 * The local migration runner. It brings a PC's database up to date every time the app starts, without ever
 * wiping data:
 *
 *  - Order: desktop/sql/000 (auth stub) → every supabase/migrations file (the schema source of truth) → the
 *    remaining desktop files in number order. Files for the cloud only (see sql/targets.json) are skipped.
 *  - Each file runs once, in its own transaction, and is recorded in `desktop_migrations` with a checksum.
 *    A failing file rolls back completely, the app does not start, and nothing already applied is touched.
 *  - Files named `*_triggers.sql` are REPEATABLE: they are generated from the list of synced tables and are safe
 *    to run again, so they run again whenever their content changed or any other migration just ran. That is
 *    what puts capture triggers on a table a future schema update adds.
 *  - Before the first change to a database that already holds data, the caller is asked to make a backup.
 *  - An advisory lock keeps two copies of the runner from migrating at once.
 *  - An already-applied file whose content changed is reported (`drifted`) but never re-run: history is not rewritten.
 */

export type MigrationFile = { name: string; kind: 'versioned' | 'repeatable'; sql: string; checksum: string };

export type MigrationDb = { query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }> };

export type MigrationResult = { applied: string[]; reapplied: string[]; drifted: string[]; backedUp: boolean };

const sum = (sql: string) => createHash('sha256').update(sql).digest('hex');

/** Reads and orders the files. Throws if a file in desktop/sql is not classified in targets.json. */
export function collectMigrations(dirs: { desktopSql: string; supabaseMigrations: string }): MigrationFile[] {
  const targetsPath = join(dirs.desktopSql, 'targets.json');
  const targets: Record<string, string> = existsSync(targetsPath) ? JSON.parse(readFileSync(targetsPath, 'utf8')) : {};
  const desktopFiles = readdirSync(dirs.desktopSql).filter((f) => f.endsWith('.sql')).sort();
  for (const f of desktopFiles) {
    if (targets[f] !== 'desktop' && targets[f] !== 'cloud') {
      throw new Error(`desktop/sql/${f} is not listed in desktop/sql/targets.json ("desktop" or "cloud"); decide where it belongs`);
    }
  }
  const mine = desktopFiles.filter((f) => targets[f] === 'desktop');
  const make = (dir: string, label: string, f: string): MigrationFile => {
    const sql = readFileSync(join(dir, f), 'utf8');
    return { name: `${label}/${f}`, kind: /_triggers\.sql$/.test(f) ? 'repeatable' : 'versioned', sql, checksum: sum(sql) };
  };
  const stub = mine.filter((f) => /^000_/.test(f));
  const rest = mine.filter((f) => !/^000_/.test(f));
  const schema = readdirSync(dirs.supabaseMigrations).filter((f) => f.endsWith('.sql')).sort();
  const all = [
    ...stub.map((f) => make(dirs.desktopSql, 'sql', f)),
    ...schema.map((f) => make(dirs.supabaseMigrations, 'migrations', f)),
    ...rest.map((f) => make(dirs.desktopSql, 'sql', f)),
  ];
  // Repeatable files go last: they describe the schema the versioned files just built.
  return [...all.filter((m) => m.kind === 'versioned'), ...all.filter((m) => m.kind === 'repeatable')];
}

/** Stable key for the advisory lock. */
const LOCK_KEY = 7_241_903;

export async function applyMigrations(
  db: MigrationDb,
  files: MigrationFile[],
  hooks: { beforeApply?: (pending: string[]) => Promise<void>; log?: (line: string) => void } = {},
): Promise<MigrationResult> {
  const log = hooks.log ?? (() => undefined);
  await db.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    await db.query(
      `CREATE TABLE IF NOT EXISTS desktop_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum text)`,
    );
    await db.query(`ALTER TABLE desktop_migrations ADD COLUMN IF NOT EXISTS checksum text`); // installs from before checksums
    const rows = (await db.query('SELECT name, checksum FROM desktop_migrations')).rows as { name: string; checksum: string | null }[];
    const done = new Map(rows.map((r) => [r.name, r.checksum]));

    const newVersioned = files.filter((f) => f.kind === 'versioned' && !done.has(f.name));
    const drifted = files.filter((f) => f.kind === 'versioned' && done.get(f.name) && done.get(f.name) !== f.checksum).map((f) => f.name);
    // A repeatable file runs when it is new or changed, or when anything else is about to run (new tables need triggers).
    const toRun = [
      ...newVersioned,
      ...files.filter((f) => f.kind === 'repeatable' && (newVersioned.length > 0 || !done.has(f.name) || done.get(f.name) !== f.checksum)),
    ];
    const result: MigrationResult = { applied: [], reapplied: [], drifted, backedUp: false };
    for (const d of drifted) log(`migration ${d} changed after it was applied; it is not run again`);

    // Old installs have rows without a checksum: record it, nothing else to do.
    for (const f of files) {
      if (f.kind === 'versioned' && done.has(f.name) && done.get(f.name) === null) {
        await db.query('UPDATE desktop_migrations SET checksum = $2 WHERE name = $1', [f.name, f.checksum]);
      }
    }
    if (!toRun.length) return result;

    if (done.size > 0 && hooks.beforeApply) {
      await hooks.beforeApply(toRun.map((f) => f.name));
      result.backedUp = true;
    }
    for (const f of toRun) {
      await db.query('BEGIN');
      try {
        // Rows an update rewrites are the system's doing, not the user's: they must not be queued for upload.
        await db.query(`SELECT set_config('sync.applying', 'on', true)`);
        await db.query(f.sql);
        await db.query(
          `INSERT INTO desktop_migrations (name, checksum) VALUES ($1, $2)
           ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()`,
          [f.name, f.checksum],
        );
        await db.query('COMMIT');
      } catch (e) {
        await db.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${f.name} failed: ${(e as Error).message}`);
      }
      (done.has(f.name) ? result.reapplied : result.applied).push(f.name);
      log(`applied ${f.name}`);
    }
    return result;
  } finally {
    await db.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
  }
}
