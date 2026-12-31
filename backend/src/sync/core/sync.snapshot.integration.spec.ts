import type { Pool } from 'pg';
import { applyBatch, appliedBatchIds } from './apply';
import { readFeed, readRows } from './feed';
import { PullClient } from './pull-client';
import { schemaFingerprint } from './schema-fingerprint';
import { SnapshotLoader } from './snapshot-loader';
import { chunkSum, SnapshotOptions, SnapshotService } from './snapshot';
import { getState, STATE } from './sync-state';
import { SyncClient } from './sync-client';
import { PUSHED_TABLES, SNAPSHOT_TABLES } from './sync-tables';
import { PullTransport } from './types';
import { pgAvailable, TENANT, TestCluster } from './test-harness';
import { closureOrder, insertSql, introspect, q } from './test-rows';

/**
 * Snapshot + pull on real Postgres 17: the cloud database streams one store, the desktop loads and
 * verifies it, then keeps pulling the cloud's changes. Rows are generated from the live schema, so
 * every column type of all 44 synced tables is in the snapshot.
 */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(240_000);

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;

const direct = (opts: SnapshotOptions = {}): PullTransport => ({
  schema: () => schemaFingerprint(cloud),
  snapshot: () => new SnapshotService(cloud, opts).stream(TENANT),
  feed: (r) => readFeed(cloud, TENANT, r),
  rows: (items) => readRows(cloud, TENANT, items),
});

const pushTransport = () => ({
  schema: () => schemaFingerprint(cloud),
  applied: (ids: string[]) => appliedBatchIds(cloud, TENANT, ids),
  push: (b: Parameters<typeof applyBatch>[2]) => applyBatch(cloud, TENANT, b),
});

/** One row of every pushed table, plus the pull-only ones, as the website would hold them. */
async function populateCloud() {
  const order = closureOrder([...PUSHED_TABLES, 'NumberSequence']);
  const generated = new Set(order);
  for (const t of order) {
    for (const tag of ['A', 'B'] as const) await cloud.query(insertSql(t, tag, generated));
  }
  // Another store's data must never reach this desktop.
  await cloud.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('foreign_cat','Not yours','22222222-2222-2222-2222-222222222222')`);
}

const where = (t: string, side: 'cloud' | 'local') => (side === 'local' ? '' : `WHERE ${t === 'Tenant' ? '"id"' : '"tenantId"'} = '${TENANT}'`);
async function expectParity(label: string) {
  for (const t of SNAPSHOT_TABLES) {
    const sql = (side: 'cloud' | 'local') => `SELECT to_jsonb(t)::text AS r FROM ${q(t)} t ${where(t, side)} ORDER BY "id"`;
    const [a, b] = await Promise.all([local.query(sql('local')), cloud.query(sql('cloud'))]);
    expect({ step: label, table: t, rows: a.rows.map((x) => x.r) }).toEqual({ step: label, table: t, rows: b.rows.map((x) => x.r) });
  }
}

const state = async (k: string) => (await getState(local, [k]))[k];
const localRows = async (t: string) => Number((await local.query(`SELECT count(*) n FROM ${q(t)}`)).rows[0].n);
const totalLocalRows = async () => {
  let n = 0;
  for (const t of SNAPSHOT_TABLES) n += await localRows(t);
  return n;
};
const pendingLog = async () => Number((await local.query(`SELECT count(*) n FROM "SyncChange" WHERE "status" <> 'SENT'`)).rows[0].n);

/** Wrap a snapshot stream so tests can break or alter it on the way. */
const tampered = (inner: PullTransport, fn: (lines: string[]) => AsyncIterable<string>): PullTransport => ({
  ...inner,
  snapshot: () =>
    (async function* () {
      const lines: string[] = [];
      for await (const l of inner.snapshot()) lines.push(l);
      yield* fn(lines);
    })(),
});

d('offline sync: snapshot and pull', () => {
  beforeAll(async () => {
    await cluster.start();
    const p = await cluster.pair();
    await introspect(p.local);
    await p.cloud.end();
    await p.local.end();
  }, 240_000);
  afterAll(async () => {
    await cluster.stop();
  });
  beforeEach(async () => {
    const p = await cluster.pair();
    cloud = p.cloud;
    local = p.local;
    cloud.on('error', () => undefined);
    local.on('error', () => undefined);
  });
  afterEach(async () => {
    await cloud.end();
    await local.end();
  });

  it('streams a store and loads it with exact parity across all 44 synced tables', async () => {
    await populateCloud();
    // The desktop starts with stale and foreign data that the copy must replace.
    const c = await local.connect();
    await c.query(`SELECT set_config('sync.applying','on',false)`);
    await c.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('stale','Stale','${TENANT}')`);
    c.release();

    const res = await new SnapshotLoader(local, direct({ chunkSize: 2 })).bootstrap();
    if (res.status !== 'OK') throw new Error(JSON.stringify(res));
    expect(res).toMatchObject({ status: 'OK', attempts: 1, tables: SNAPSHOT_TABLES.length });
    // (a failure prints the loader's own reason via the matcher above)
    await expectParity('after snapshot');
    expect(await localRows('Category')).toBe(Number((await cloud.query(`SELECT count(*) n FROM "Category" WHERE "tenantId" = '${TENANT}'`)).rows[0].n));
    expect((await local.query(`SELECT 1 FROM "Category" WHERE "id" IN ('stale','foreign_cat')`)).rowCount).toBe(0);
    expect((await local.query(`SELECT 1 FROM "Tenant" WHERE "id" <> '${TENANT}'`)).rowCount).toBe(0);
    expect(await state(STATE.snapshotComplete)).toBe('true');
    expect(await state(STATE.pullCursor)).toMatch(/^\d+$/);
    expect(await pendingLog()).toBe(0); // loading is not a local edit
  });

  it('is deterministic about chunks: numbered 1..n, checksummed, every table closed with a count and hash', async () => {
    await populateCloud();
    const lines: string[] = [];
    for await (const l of new SnapshotService(cloud, { chunkSize: 1 }).stream(TENANT)) lines.push(l);
    const recs = lines.map((l) => JSON.parse(l));
    expect(recs[0].t).toBe('begin');
    expect(recs[recs.length - 1]).toMatchObject({ t: 'end' });
    const chunks = recs.filter((r) => r.t === 'chunk');
    expect(chunks.map((c) => c.n)).toEqual(chunks.map((_, i) => i + 1));
    for (const c of chunks) {
      expect(c.rows.length).toBe(1);
      expect(chunkSum(c.rows)).toBe(c.sum);
    }
    expect(recs.filter((r) => r.t === 'table').length).toBe(SNAPSHOT_TABLES.length);
    // Numbers travel as strings, never as JavaScript numbers.
    const stock = chunks.find((c) => c.table === 'StockLevel')!.rows[0];
    expect(typeof stock.quantity).toBe('string');
  });

  it('a stream that dies mid-way wipes the partial copy and restarts from a fresh download', async () => {
    await populateCloud();
    let attempt = 0;
    let completeWhileLoading: string | undefined;
    const flaky: PullTransport = tampered(direct({ chunkSize: 2 }), async function* (lines) {
      attempt++;
      for (let i = 0; i < lines.length; i++) {
        if (attempt === 1 && i === Math.floor(lines.length / 2)) throw new Error('connection reset');
        if (attempt === 2 && i === 5) completeWhileLoading = await state(STATE.snapshotComplete);
        yield lines[i];
      }
    });
    const res = await new SnapshotLoader(local, flaky).bootstrap(2);
    expect(res).toMatchObject({ status: 'OK', attempts: 2 });
    expect(completeWhileLoading).toBe('false'); // never "complete" until every table verified
    await expectParity('after restart');
    expect(await state(STATE.snapshotComplete)).toBe('true');
  });

  it('when every attempt fails the desktop is left as it was and incomplete, not half-filled', async () => {
    await populateCloud();
    const before = await totalLocalRows();
    const broken = tampered(direct({ chunkSize: 2 }), async function* (lines) {
      for (let i = 0; i < Math.floor(lines.length / 2); i++) yield lines[i];
      throw new Error('connection reset');
    });
    const res = await new SnapshotLoader(local, broken).bootstrap(2);
    expect(res).toMatchObject({ status: 'FAILED', attempts: 2 });
    expect(await totalLocalRows()).toBe(before);
    expect(await state(STATE.snapshotComplete)).toBe('false');
    expect(await state(STATE.snapshotState)).toBe('FAILED');
    expect(await state(STATE.snapshotError)).toContain('connection reset');
    // And the pull refuses to run on top of it.
    expect(await new PullClient(local, direct()).pull()).toEqual({ status: 'NO_SNAPSHOT' });
  });

  it('refuses a stream cut short, a corrupt chunk, and content that differs from the cloud', async () => {
    await populateCloud();
    const cases: Array<[string, (lines: string[]) => AsyncIterable<string>, RegExp]> = [
      ['no end record', async function* (l) { yield* l.slice(0, -1); }, /ended early/],
      ['corrupt chunk (checksum)', async function* (l) {
        const i = l.findIndex((x) => JSON.parse(x).t === 'chunk');
        const rec = JSON.parse(l[i]);
        rec.rows[0].tenantId = TENANT; // same tenant, but change another value
        const key = Object.keys(rec.rows[0]).find((k) => typeof rec.rows[0][k] === 'string' && k !== 'id' && k !== 'tenantId')!;
        rec.rows[0][key] = 'tampered';
        yield* l.slice(0, i); yield JSON.stringify(rec); yield* l.slice(i + 1);
      }, /corrupt/],
      ['chunk dropped', async function* (l) {
        const i = l.findIndex((x) => JSON.parse(x).t === 'chunk');
        yield* l.slice(0, i); yield* l.slice(i + 1);
      }, /arrived where|received/],
      ['content altered with a valid checksum (hash of what is stored must match)', async function* (l) {
        const i = l.findIndex((x) => { const r = JSON.parse(x); return r.t === 'chunk' && r.table === 'Product'; });
        const rec = JSON.parse(l[i]);
        rec.rows[0].name = 'sneaky';
        rec.sum = chunkSum(rec.rows);
        yield* l.slice(0, i); yield JSON.stringify(rec); yield* l.slice(i + 1);
      }, /hash mismatch/],
    ];
    const before = await totalLocalRows();
    for (const [label, fn, expected] of cases) {
      const res = await new SnapshotLoader(local, tampered(direct({ chunkSize: 2 }), fn)).bootstrap(1);
      expect({ label, status: res.status }).toEqual({ label, status: 'FAILED' });
      expect({ label, error: (res as { error: string }).error }).toEqual({ label, error: expect.stringMatching(expected) });
      expect(await totalLocalRows()).toBe(before);
      expect(await state(STATE.snapshotComplete)).toBe('false');
    }
  });

  it('never wipes the desktop when it holds unsent changes, when offline, or when the schema differs', async () => {
    await populateCloud();
    await local.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('mine','Unsent','${TENANT}')`);
    expect(await new SnapshotLoader(local, direct()).bootstrap()).toEqual({ status: 'UNSENT_CHANGES', unsent: 1 });
    expect((await local.query(`SELECT 1 FROM "Category" WHERE "id" = 'mine'`)).rowCount).toBe(1);

    await local.query(`DELETE FROM "SyncChange"`);
    const offline = { ...direct(), schema: async () => { throw new Error('fetch failed'); } };
    expect(await new SnapshotLoader(local, offline).bootstrap()).toMatchObject({ status: 'OFFLINE' });
    expect((await local.query(`SELECT 1 FROM "Category" WHERE "id" = 'mine'`)).rowCount).toBe(1);

    await cloud.query(`ALTER TABLE "Category" ADD COLUMN "extra" text`);
    expect(await new SnapshotLoader(local, direct()).bootstrap()).toMatchObject({ status: 'SCHEMA_MISMATCH' });
    expect((await local.query(`SELECT 1 FROM "Category" WHERE "id" = 'mine'`)).rowCount).toBe(1);
  });

  it('pull picks up changes made before, during and after the snapshot: no gap, no duplicate', async () => {
    await populateCloud();
    // An older transaction still open when the snapshot starts holds its horizon back, so the feed
    // window reaches back over changes the snapshot already contains.
    const old = await cloud.connect();
    await old.query('BEGIN');
    await old.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('old_open','Commits during','${TENANT}')`);
    await cloud.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('pre_snap','In the snapshot','${TENANT}')`);

    let oldCommitted = false;
    const loader = new SnapshotLoader(
      local,
      direct({
        chunkSize: 2,
        afterChunk: async (n) => {
          if (n !== 3) return;
          await old.query('COMMIT'); // began before the snapshot, commits after it: not in it
          oldCommitted = true;
          await cloud.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('during_ins','Inserted during','${TENANT}')`);
          await cloud.query(`UPDATE "Product" SET "name" = 'Renamed during' WHERE "id" = 'rA_Product'`);
          await cloud.query(`DELETE FROM "Category" WHERE "id" = 'rB_Category' AND NOT EXISTS (SELECT 1 FROM "SubCategory" WHERE "categoryId" = 'rB_Category')`);
        },
      }),
    );
    expect(await loader.bootstrap()).toMatchObject({ status: 'OK' });
    old.release();
    expect(oldCommitted).toBe(true);
    const have = async (id: string) => (await local.query(`SELECT 1 FROM "Category" WHERE "id" = $1`, [id])).rowCount === 1;
    expect(await have('pre_snap')).toBe(true);
    expect(await have('old_open')).toBe(false);
    expect(await have('during_ins')).toBe(false);

    await cloud.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('after_ins','Inserted after','${TENANT}')`);

    // What the feed offers: with the snapshot filter nothing the snapshot holds; without it, the duplicate shows.
    const lsn = (await state(STATE.snapshotLsn))!;
    const cursor = (await state(STATE.pullCursor))!;
    const filtered = (await readFeed(cloud, TENANT, { cursor, snapshot: lsn, limit: 1000 })).changes.map((c) => `${c.table}#${c.rowId}`);
    const unfiltered = (await readFeed(cloud, TENANT, { cursor, snapshot: null, limit: 1000 })).changes.map((c) => `${c.table}#${c.rowId}`);
    expect(unfiltered).toContain('Category#pre_snap');
    expect(filtered).not.toContain('Category#pre_snap');
    expect(filtered.sort()).toEqual(['Category#after_ins', 'Category#during_ins', 'Category#old_open', 'Product#rA_Product', ...(filtered.includes('Category#rB_Category') ? ['Category#rB_Category'] : [])].sort());

    const pull = new PullClient(local, direct(), 2); // tiny pages exercise the window paging
    const res = await pull.pull();
    expect(res).toMatchObject({ status: 'OK', deferred: 0 });
    expect((res as { applied: number }).applied).toBe(filtered.length);
    expect((res as { pages: number }).pages).toBeGreaterThan(1);
    await expectParity('after pull');

    // Nothing new: nothing applied (no duplicates on a second run).
    expect(await pull.pull()).toMatchObject({ status: 'OK', applied: 0, deferred: 0 });
    expect(await pendingLog()).toBe(0); // pulling is not a local edit
  });

  it('a transaction that commits late is never skipped by the cursor', async () => {
    await populateCloud();
    await new SnapshotLoader(local, direct()).bootstrap();
    const slow = await cloud.connect();
    await slow.query('BEGIN');
    await slow.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('slow','Slow tx','${TENANT}')`); // takes its change number first
    await cloud.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('fast','Fast tx','${TENANT}')`); // commits first

    const pull = new PullClient(local, direct());
    await pull.pull();
    // The slow transaction is still running, so the cursor must not pass it, even though "fast" is newer.
    expect((await local.query(`SELECT 1 FROM "Category" WHERE "id" IN ('slow','fast')`)).rowCount).toBe(0);

    await slow.query('COMMIT');
    slow.release();
    expect(await pull.pull()).toMatchObject({ status: 'OK', applied: 2 });
    await expectParity('late commit');
    expect(await pull.pull()).toMatchObject({ status: 'OK', applied: 0 });
  });

  it('defers a row the desktop has changed itself, and applies the CURRENT cloud row once the push has gone through', async () => {
    await populateCloud();
    await cloud.query(`INSERT INTO "StockLevel" ("id","productId","warehouseId","quantity","tenantId") VALUES ('sl_x','p1','w1',10,'${TENANT}')`);
    await new SnapshotLoader(local, direct()).bootstrap();

    // Offline: a sale takes one unit. Online meanwhile: another sale takes two, and an unrelated row changes.
    await local.query(`UPDATE "StockLevel" SET "quantity" = 9 WHERE "id" = 'sl_x'`);
    await cloud.query(`UPDATE "StockLevel" SET "quantity" = 8 WHERE "id" = 'sl_x'`);
    await cloud.query(`UPDATE "Category" SET "name" = 'Renamed online' WHERE "id" = 'c1'`);

    const pull = new PullClient(local, direct());
    const first = await pull.pull();
    expect(first).toMatchObject({ status: 'OK', applied: 1, deferred: 1 });
    expect((await local.query(`SELECT "quantity"::float8 q FROM "StockLevel" WHERE "id" = 'sl_x'`)).rows[0].q).toBe(9); // desktop's edit not overwritten
    expect((await local.query(`SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).rows[0].name).toBe('Renamed online');
    expect(await pull.deferredCount()).toBe(1);

    // Still pending: still deferred, still untouched.
    expect(await pull.pull()).toMatchObject({ status: 'OK', resolved: 0 });
    expect((await local.query(`SELECT "quantity"::float8 q FROM "StockLevel" WHERE "id" = 'sl_x'`)).rows[0].q).toBe(9);

    // Push: stock is applied as a difference (10 -> 9 is -1), so the cloud ends at 7.
    expect(await new SyncClient(local, pushTransport(), 'dev1').run()).toMatchObject({ status: 'OK' });
    expect((await cloud.query(`SELECT "quantity"::float8 q FROM "StockLevel" WHERE "id" = 'sl_x'`)).rows[0].q).toBe(7);

    const after = await pull.pull();
    expect(after).toMatchObject({ status: 'OK', resolved: 1 });
    expect((await local.query(`SELECT "quantity"::float8 q FROM "StockLevel" WHERE "id" = 'sl_x'`)).rows[0].q).toBe(7); // the cloud's value, not the stale 8
    expect(await pull.deferredCount()).toBe(0);
    await expectParity('after push and pull');
    expect(await pendingLog()).toBe(0);
  });

  it('never overwrites a desktop change the cloud refused (parked): the row stays deferred', async () => {
    await populateCloud();
    await new SnapshotLoader(local, direct()).bootstrap();
    await local.query(`UPDATE "Category" SET "name" = 'Desktop name' WHERE "id" = 'c1'`);
    await cloud.query(`UPDATE "Category" SET "name" = 'Cloud name' WHERE "id" = 'c1'`);

    const pull = new PullClient(local, direct());
    expect(await pull.pull()).toMatchObject({ status: 'OK', deferred: 1 });
    expect(await new SyncClient(local, pushTransport(), 'dev1').run()).toMatchObject({ status: 'PARKED' });
    expect(await pull.pull()).toMatchObject({ status: 'OK', resolved: 0 });
    expect((await local.query(`SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).rows[0].name).toBe('Desktop name');
    expect(await pull.deferredCount()).toBe(1);
  });

  /** A client nothing else points at, with one address, as the website would hold it. */
  const addClient = async (clientId: string, addrId: string) => {
    const generated = new Set(['Client', 'ClientAddress']);
    await cloud.query(insertSql('Client', 'B', generated).replace(/rB_Client/g, clientId));
    await cloud.query(insertSql('ClientAddress', 'B', generated).replace(/rB_ClientAddress/g, addrId).replace(/rB_Client/g, clientId));
  };

  it('pull deletes and cascades like the cloud', async () => {
    await populateCloud();
    await addClient('rX_Client', 'rX_Addr');
    await new SnapshotLoader(local, direct()).bootstrap();
    expect((await local.query(`SELECT 1 FROM "ClientAddress" WHERE "id" = 'rX_Addr'`)).rowCount).toBe(1);
    await cloud.query(`DELETE FROM "Client" WHERE "id" = 'rX_Client'`); // cascades to its address
    expect(await new PullClient(local, direct()).pull()).toMatchObject({ status: 'OK', deferred: 0 });
    expect((await local.query(`SELECT 1 FROM "ClientAddress" WHERE "id" = 'rX_Addr'`)).rowCount).toBe(0);
    await expectParity('after cloud delete');
  });

  it('refuses a desktop parent delete that would silently remove children created online (known limit, now flagged)', async () => {
    await populateCloud();
    await addClient('rX_Client', 'rX_Addr');
    await new SnapshotLoader(local, direct()).bootstrap();

    // Online, after the copy: a second address appears under the client. The desktop never sees it.
    await addClient('rY_Client', 'rY_Addr');
    await cloud.query(`UPDATE "ClientAddress" SET "clientId" = 'rX_Client' WHERE "id" = 'rY_Addr'`);

    // Offline: the desktop deletes the client (its own address goes with it).
    await local.query(`DELETE FROM "Client" WHERE "id" = 'rX_Client'`);
    const res = await new SyncClient(local, pushTransport(), 'dev1').run();
    expect(res).toMatchObject({ status: 'PARKED' });
    expect((res as { reason: string }).reason).toMatch(/CASCADE_LOSS/);

    // Nothing was lost in the cloud, and the refusal is on record.
    expect((await cloud.query(`SELECT 1 FROM "ClientAddress" WHERE "id" = 'rY_Addr'`)).rowCount).toBe(1);
    expect((await cloud.query(`SELECT 1 FROM "Client" WHERE "id" = 'rX_Client'`)).rowCount).toBe(1);
    const conflicts = await cloud.query(`SELECT "reason","table","rowId" FROM "SyncConflict"`);
    expect(conflicts.rows).toEqual([{ reason: 'CASCADE_LOSS', table: 'Client', rowId: 'rX_Client' }]);
  });
});
