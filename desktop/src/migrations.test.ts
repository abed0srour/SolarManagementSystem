import assert from 'node:assert/strict';
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { applyMigrations, collectMigrations } from './migrations';

/** These run against a real throwaway Postgres 17. They are skipped (and say so) when none is installed. */
const PG_BIN = process.env.SYNC_TEST_PG_BIN ?? 'C:\\Program Files\\PostgreSQL\\17\\bin';
const exe = (n: string) => join(PG_BIN, process.platform === 'win32' ? `${n}.exe` : n);
const available = existsSync(exe('postgres'));
const REPO = resolve(__dirname, '..', '..');

let dir = '';
let proc: ChildProcess | null = null;
let port = 0;
let seq = 0;

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });

async function freshDb(): Promise<Client> {
  const name = `m${++seq}`;
  const admin = new Client({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const c = new Client({ host: '127.0.0.1', port, user: 'postgres', database: name });
  await c.connect();
  return c;
}

/** A tiny fake project: one cloud-style migration folder and one desktop sql folder. */
function fakeProject(files: { schema: Record<string, string>; desktop: Record<string, string>; targets: Record<string, string> }) {
  const root = mkdtempSync(join(dir, 'proj-'));
  const schema = join(root, 'migrations');
  const sql = join(root, 'sql');
  mkdirSync(schema);
  mkdirSync(sql);
  for (const [n, s] of Object.entries(files.schema)) writeFileSync(join(schema, n), s);
  for (const [n, s] of Object.entries(files.desktop)) writeFileSync(join(sql, n), s);
  writeFileSync(join(sql, 'targets.json'), JSON.stringify(files.targets));
  return { desktopSql: sql, supabaseMigrations: schema, root };
}

const base = {
  schema: { '20260101_a.sql': 'CREATE TABLE "A" (id int);' },
  desktop: {
    '000_stub.sql': 'CREATE TABLE stub (id int);',
    '001_infra.sql': 'CREATE TABLE infra (id int);',
    '002_x_triggers.sql': 'CREATE TABLE IF NOT EXISTS trig_runs (n serial); INSERT INTO trig_runs DEFAULT VALUES;',
    '003_cloud_only.sql': 'CREATE TABLE "SyncFeed" (id int);',
  },
  targets: { '000_stub.sql': 'desktop', '001_infra.sql': 'desktop', '002_x_triggers.sql': 'desktop', '003_cloud_only.sql': 'cloud' },
};

describe('migration runner (real Postgres 17)', { skip: available ? false : `no Postgres 17 at ${PG_BIN} (set SYNC_TEST_PG_BIN)` }, () => {
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'desktop-mig-'));
    const data = join(dir, 'data');
    execFileSync(exe('initdb'), ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8'], { stdio: 'ignore' });
    port = await freePort();
    proc = spawn(exe('postgres'), ['-D', data, '-p', String(port), '-c', 'listen_addresses=127.0.0.1'], { stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      try {
        const c = new Client({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres' });
        await c.connect();
        await c.end();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    throw new Error('test postgres did not start');
  });

  after(() => {
    try {
      execFileSync(exe('pg_ctl'), ['-D', join(dir, 'data'), '-m', 'immediate', 'stop'], { stdio: 'ignore' });
    } catch {
      proc?.kill();
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('marks an update as a system change, so rows it rewrites are not queued for upload', async () => {
    const p = fakeProject({ ...base, schema: { '20260101_a.sql': `CREATE TABLE seen AS SELECT current_setting('sync.applying', true) AS v;` } });
    const c = await freshDb();
    await applyMigrations(c, collectMigrations(p));
    assert.equal((await c.query('SELECT v FROM seen')).rows[0].v, 'on');
    assert.notEqual((await c.query(`SELECT current_setting('sync.applying', true) AS v`)).rows[0].v, 'on', 'only for the update itself');
    await c.end();
  });

  it('applies desktop files in order, skips cloud-only files, and a second start does nothing', async () => {
    const p = fakeProject(base);
    const c = await freshDb();
    let backups = 0;
    const r1 = await applyMigrations(c, collectMigrations(p), { beforeApply: async () => void backups++ });
    assert.deepEqual(r1.applied, ['sql/000_stub.sql', 'migrations/20260101_a.sql', 'sql/001_infra.sql', 'sql/002_x_triggers.sql']);
    assert.equal(backups, 0, 'a brand-new database has nothing to back up');
    assert.equal((await c.query(`SELECT to_regclass('"SyncFeed"') AS t`)).rows[0].t, null, 'cloud-only file was not applied');

    const r2 = await applyMigrations(c, collectMigrations(p), { beforeApply: async () => void backups++ });
    assert.deepEqual([r2.applied, r2.reapplied], [[], []]);
    assert.equal(backups, 0);
    assert.equal((await c.query('SELECT count(*)::int n FROM trig_runs')).rows[0].n, 1, 'the repeatable file did not run again');
    await c.end();
  });

  it('a later schema update applies on top of existing data: backup first, data kept, triggers re-run', async () => {
    const p = fakeProject(base);
    const c = await freshDb();
    await applyMigrations(c, collectMigrations(p));
    await c.query(`INSERT INTO "A" (id) VALUES (1), (2), (3)`); // the user's data

    writeFileSync(join(p.supabaseMigrations, '20260201_b.sql'), 'CREATE TABLE "B" (id int); ALTER TABLE "A" ADD COLUMN note text;');
    const pendingSeen: string[][] = [];
    const r = await applyMigrations(c, collectMigrations(p), { beforeApply: async (pending) => void pendingSeen.push(pending) });

    assert.deepEqual(r.applied, ['migrations/20260201_b.sql']);
    assert.deepEqual(r.reapplied, ['sql/002_x_triggers.sql'], 'triggers are installed again so a new table is covered');
    assert.equal(r.backedUp, true);
    assert.deepEqual(pendingSeen, [['migrations/20260201_b.sql', 'sql/002_x_triggers.sql']]);
    assert.equal((await c.query('SELECT count(*)::int n FROM "A"')).rows[0].n, 3, 'existing rows survive');
    assert.equal((await c.query('SELECT count(*)::int n FROM trig_runs')).rows[0].n, 2);
    await c.end();
  });

  it('a failing migration rolls back completely, keeps earlier work, and is retried next start', async () => {
    const p = fakeProject(base);
    const c = await freshDb();
    await applyMigrations(c, collectMigrations(p));
    writeFileSync(join(p.supabaseMigrations, '20260301_bad.sql'), 'CREATE TABLE "C" (id int); SELECT 1/0;');
    await assert.rejects(applyMigrations(c, collectMigrations(p)), /20260301_bad\.sql failed/);
    assert.equal((await c.query(`SELECT to_regclass('"C"') AS t`)).rows[0].t, null, 'half a migration is never left behind');
    assert.equal((await c.query(`SELECT count(*)::int n FROM desktop_migrations WHERE name = 'migrations/20260301_bad.sql'`)).rows[0].n, 0);

    writeFileSync(join(p.supabaseMigrations, '20260301_bad.sql'), 'CREATE TABLE "C" (id int);'); // fixed in the next release
    const r = await applyMigrations(c, collectMigrations(p));
    assert.deepEqual(r.applied, ['migrations/20260301_bad.sql']);
    await c.end();
  });

  it('refuses to start on a file nobody classified, and reports (but does not re-run) a changed old migration', async () => {
    const p = fakeProject(base);
    writeFileSync(join(p.desktopSql, '007_new.sql'), 'SELECT 1;');
    assert.throws(() => collectMigrations(p), /007_new\.sql is not listed in desktop\/sql\/targets\.json/);
    rmSync(join(p.desktopSql, '007_new.sql'));

    const c = await freshDb();
    await applyMigrations(c, collectMigrations(p));
    writeFileSync(join(p.supabaseMigrations, '20260101_a.sql'), 'CREATE TABLE "A" (id int, extra int);'); // edited after release
    const lines: string[] = [];
    const r = await applyMigrations(c, collectMigrations(p), { log: (l) => lines.push(l) });
    assert.deepEqual(r.drifted, ['migrations/20260101_a.sql']);
    assert.deepEqual(r.applied, []);
    assert.ok(lines.some((l) => /changed after it was applied/.test(l)));
    await c.end();
  });

  it('adopts an install made before checksums existed without re-running its migrations', async () => {
    const p = fakeProject(base);
    const c = await freshDb();
    await applyMigrations(c, collectMigrations(p));
    await c.query('ALTER TABLE desktop_migrations DROP COLUMN checksum'); // what an old install looks like
    await c.query(`INSERT INTO "A" (id) VALUES (7)`);
    const r = await applyMigrations(c, collectMigrations(p));
    assert.deepEqual(r.applied, []);
    assert.deepEqual(r.reapplied, ['sql/002_x_triggers.sql'], 'only the repeatable file runs again; it is safe to');
    assert.equal((await c.query('SELECT count(*)::int n FROM "A"')).rows[0].n, 1);
    assert.equal((await c.query(`SELECT count(*)::int n FROM desktop_migrations WHERE checksum IS NULL`)).rows[0].n, 0);
    await c.end();
  });

  it('two runners at once never apply the same migration twice', async () => {
    const p = fakeProject(base);
    const c1 = await freshDb();
    const dbName = (await c1.query('SELECT current_database() d')).rows[0].d as string;
    const c2 = new Client({ host: '127.0.0.1', port, user: 'postgres', database: dbName });
    await c2.connect();
    const [a, b] = await Promise.all([applyMigrations(c1, collectMigrations(p)), applyMigrations(c2, collectMigrations(p))]);
    assert.equal(a.applied.length + b.applied.length, 4, 'each file applied exactly once between them');
    await c1.end();
    await c2.end();
  });

  it('the real project files migrate a fresh database: sync infrastructure in, cloud-only feed out', { timeout: 180_000 }, async () => {
    const dirs = { desktopSql: join(REPO, 'desktop', 'sql'), supabaseMigrations: join(REPO, 'supabase', 'migrations') };
    const c = await freshDb();
    const r = await applyMigrations(c, collectMigrations(dirs));
    assert.ok(r.applied.includes('sql/001_sync_infrastructure.sql'));
    assert.ok(r.applied.includes('sql/006_device_credential.sql'));
    for (const cloudOnly of ['sql/003_cloud_feed.sql', 'sql/004_cloud_feed_triggers.sql', 'sql/005_number_grant_cloud.sql']) {
      assert.ok(!r.applied.includes(cloudOnly), `${cloudOnly} must not be applied on a PC`);
    }
    const has = async (t: string) => (await c.query(`SELECT to_regclass($1) AS t`, [`"${t}"`])).rows[0].t !== null;
    assert.equal(await has('SyncState'), true);
    assert.equal(await has('SyncChange'), true);
    assert.equal(await has('SyncFeed'), false, 'the cloud change feed does not exist on a PC');
    const trg = await c.query(`SELECT count(*)::int n FROM pg_trigger WHERE tgname = 'sync_capture_trg'`);
    assert.equal(trg.rows[0].n, 44, 'capture trigger on every synced table');
    const again = await applyMigrations(c, collectMigrations(dirs));
    assert.deepEqual([again.applied, again.reapplied], [[], []]);
    await c.end();
  });
});
