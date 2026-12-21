import type { Pool } from 'pg';
import { applyBatch, appliedBatchIds } from './apply';
import { conflictCode, conflictKind, ConflictService, diffRow } from './conflicts';
import { runCycle } from './cycle';
import { readFeed, readRows } from './feed';
import { PullClient } from './pull-client';
import { schemaFingerprint } from './schema-fingerprint';
import { SnapshotLoader } from './snapshot-loader';
import { SnapshotService } from './snapshot';
import { SyncClient } from './sync-client';
import { SNAPSHOT_TABLES } from './sync-tables';
import { PullTransport, SyncTransport } from './types';
import { pgAvailable, TENANT, TestCluster } from './test-harness';
import { insertSql, introspect, q } from './test-rows';

/**
 * The conflict screen's engine on real Postgres 17: what a parked batch looks like next to the cloud's
 * current rows, and the two safe ways out (keep the cloud's version, or send the batch again).
 */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(240_000);

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;

type Both = SyncTransport & PullTransport;
const direct = (): Both => ({
  schema: () => schemaFingerprint(cloud),
  snapshot: () => new SnapshotService(cloud).stream(TENANT),
  feed: (r) => readFeed(cloud, TENANT, r),
  rows: (items) => readRows(cloud, TENANT, items),
  applied: (ids) => appliedBatchIds(cloud, TENANT, ids),
  push: (b) => applyBatch(cloud, TENANT, b),
});

const one = async (db: Pool, sql: string) => (await db.query(sql)).rows[0];
const pushRun = () => new SyncClient(local, direct(), 'dev1').run();

async function expectParity(label: string) {
  for (const t of SNAPSHOT_TABLES) {
    const sql = (side: 'cloud' | 'local') => `SELECT to_jsonb(t)::text AS r FROM ${q(t)} t ${side === 'local' ? '' : `WHERE ${t === 'Tenant' ? '"id"' : '"tenantId"'} = '${TENANT}'`} ORDER BY "id"`;
    const [a, b] = await Promise.all([local.query(sql('local')), cloud.query(sql('cloud'))]);
    expect({ step: label, table: t, rows: a.rows.map((x) => x.r) }).toEqual({ step: label, table: t, rows: b.rows.map((x) => x.r) });
  }
}

/** A desktop that has the store loaded, then edits Category c1 while the cloud edits it too. */
async function parkedCategoryConflict() {
  await new SnapshotLoader(local, direct()).bootstrap();
  await local.query(`UPDATE "Category" SET "name" = 'Desktop name' WHERE "id" = 'c1'`);
  await cloud.query(`UPDATE "Category" SET "name" = 'Cloud name' WHERE "id" = 'c1'`);
  expect(await pushRun()).toMatchObject({ status: 'PARKED' });
}

const addClient = async (clientId: string, addrId: string) => {
  const generated = new Set(['Client', 'ClientAddress']);
  await cloud.query(insertSql('Client', 'B', generated).replace(/rB_Client/g, clientId));
  await cloud.query(insertSql('ClientAddress', 'B', generated).replace(/rB_ClientAddress/g, addrId).replace(/rB_Client/g, clientId));
};

describe('conflict helpers', () => {
  it('reads the code and the screen group from the cloud wording', () => {
    const cases: Array<[string, string, string]> = [
      ['CLOUD_CHANGED: Category#c1 was changed in the cloud since it was copied', 'CLOUD_CHANGED', 'CONFLICT'],
      ['ROW_MISSING: Category#c1 no longer exists in the cloud', 'ROW_MISSING', 'CONFLICT'],
      ['ROW_EXISTS: Category#c1 already exists with different data', 'ROW_EXISTS', 'CONFLICT'],
      ['CASCADE_MISMATCH: Client#x was deleted by a cascade', 'CASCADE_MISMATCH', 'CONFLICT'],
      ['INVARIANT: StockLevel#x: would go negative', 'INVARIANT', 'INVARIANT'],
      ['CASCADE_LOSS: Client#x: deleting it would remove 1 row', 'CASCADE_LOSS', 'CASCADE_LOSS'],
      ['DB_ERROR: duplicate key', 'DB_ERROR', 'DB_ERROR'],
      ['TENANT_MISMATCH: Category#c1', 'TENANT_MISMATCH', 'OTHER'],
      ['something else', 'UNKNOWN', 'OTHER'],
    ];
    for (const [text, code, kind] of cases) expect([conflictCode(text), conflictKind(text)]).toEqual([code, kind]);
    expect([conflictCode(null), conflictKind(null)]).toEqual(['UNKNOWN', 'OTHER']);
  });

  it('diffs three versions of a row and says who changed what', () => {
    const base = { id: 'a', name: 'Old', qty: '5', note: null };
    const mine = { id: 'a', name: 'Mine', qty: '5', note: null };
    const cloudRow = { id: 'a', name: 'Theirs', qty: '7', note: null };
    expect(diffRow(base, mine, cloudRow)).toEqual([
      { column: 'name', base: 'Old', mine: 'Mine', cloud: 'Theirs', changedByMe: true, changedInCloud: true },
      { column: 'qty', base: '5', mine: '5', cloud: '7', changedByMe: false, changedInCloud: true },
    ]);
    // Cloud unreachable: only the desktop's own edit is shown.
    expect(diffRow(base, mine, undefined)).toEqual([{ column: 'name', base: 'Old', mine: 'Mine', cloud: undefined, changedByMe: true, changedInCloud: false }]);
    // The cloud deleted the row.
    expect(diffRow(base, mine, null).map((f) => f.column)).toEqual(['id', 'name', 'qty']);
  });
});

d('offline sync: conflict screen engine', () => {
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

  it('lists a parked batch with the refused change, its kind, and base / mine / cloud for every changed field', async () => {
    await parkedCategoryConflict();
    const svc = new ConflictService(local, direct());
    expect(await svc.count()).toBe(1);
    const list = await svc.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'CONFLICT', code: 'CLOUD_CHANGED', cloudChecked: true });
    expect(list[0].reason).toMatch(/^CLOUD_CHANGED/);
    expect(list[0].changes).toHaveLength(1);
    const ch = list[0].changes[0];
    expect(ch).toMatchObject({ table: 'Category', rowId: 'c1', op: 'UPDATE', refused: true });
    expect(ch.fields).toEqual([{ column: 'name', base: 'Panels', mine: 'Desktop name', cloud: 'Cloud name', changedByMe: true, changedInCloud: true }]);
    // Looking at a conflict changes nothing anywhere.
    expect((await one(cloud, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Cloud name');
    expect(await svc.count()).toBe(1);
  });

  it('still lists conflicts when the cloud cannot be reached, marking the cloud side as unknown', async () => {
    await parkedCategoryConflict();
    const offline = { ...direct(), rows: async () => Promise.reject(new Error('ECONNREFUSED')) };
    const list = await new ConflictService(local, offline).list();
    expect(list[0].cloudChecked).toBe(false);
    expect(list[0].changes[0].cloudRow).toBeUndefined();
    expect(list[0].changes[0].fields).toEqual([{ column: 'name', base: 'Panels', mine: 'Desktop name', cloud: undefined, changedByMe: true, changedInCloud: false }]);
  });

  it('Keep cloud: drops the desktop edit, takes the cloud row, unblocks syncing, and never writes to the cloud', async () => {
    await parkedCategoryConflict();
    const cloudBefore = (await one(cloud, `SELECT to_jsonb(c)::text j FROM "Category" c WHERE "id" = 'c1'`)).j;
    const svc = new ConflictService(local, direct());
    const [item] = await svc.list();

    expect(await svc.keepCloud(item.id)).toMatchObject({ status: 'OK', discarded: 1, applied: 1, deferred: 0 });
    expect((await one(local, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Cloud name');
    expect(await svc.count()).toBe(0);
    expect(Number((await one(local, `SELECT count(*) n FROM "SyncChange" WHERE "status" <> 'SENT'`)).n)).toBe(0);
    expect(Number((await one(local, `SELECT count(*) n FROM "SyncPullDeferred"`)).n)).toBe(0);
    expect((await one(cloud, `SELECT to_jsonb(c)::text j FROM "Category" c WHERE "id" = 'c1'`)).j).toBe(cloudBefore);

    // Syncing works again, and a full cycle ends in exact parity.
    expect(await pushRun()).toMatchObject({ status: 'NOTHING' });
    expect(await runCycle(local, direct(), 'dev1')).toMatchObject({ outcome: 'OK' });
    await expectParity('after keep cloud');
    // The applied cloud row did not come back as a new desktop edit.
    expect(Number((await one(local, `SELECT count(*) n FROM "SyncChange"`)).n)).toBe(0);
  });

  it('Keep cloud with no connection changes nothing: the conflict stays exactly as it was', async () => {
    await parkedCategoryConflict();
    const down = { ...direct(), rows: async () => Promise.reject(new Error('ECONNREFUSED')) };
    const svc = new ConflictService(local, down);
    const [item] = await new ConflictService(local, direct()).list();
    expect(await svc.keepCloud(item.id)).toMatchObject({ status: 'OFFLINE' });
    expect(await svc.count()).toBe(1);
    expect((await one(local, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Desktop name');
    expect((await one(local, `SELECT "status" FROM "SyncChange" WHERE "table" = 'Category'`)).status).toBe('PARKED');
  });

  it('Keep cloud survives the connection dropping right after the choice: the rows are queued and the next cycle finishes the job', async () => {
    await parkedCategoryConflict();
    const [item] = await new ConflictService(local, direct()).list();
    // First rows() call (the reachability check) works, every later one fails.
    let calls = 0;
    const flaky = { ...direct(), rows: (items: Parameters<Both['rows']>[0]) => (calls++ === 0 ? readRows(cloud, TENANT, items) : Promise.reject(new Error('dropped'))) };
    const r = await new ConflictService(local, flaky).keepCloud(item.id);
    expect(r).toMatchObject({ status: 'OK', discarded: 1, applied: 0, deferred: 1 });
    // The edit is gone from the queue and the row is waiting for the cloud's version.
    expect(Number((await one(local, `SELECT count(*) n FROM "SyncChange" WHERE "status" <> 'SENT'`)).n)).toBe(0);
    expect(await one(local, `SELECT "reason" FROM "SyncPullDeferred" WHERE "rowId" = 'c1'`)).toEqual({ reason: 'KEEP_CLOUD' });

    expect(await runCycle(local, direct(), 'dev1')).toMatchObject({ outcome: 'OK' });
    expect((await one(local, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Cloud name');
    await expectParity('after reconnect');
  });

  it('Retry: puts the batch back in the queue; once the cause is fixed the next push goes through', async () => {
    await parkedCategoryConflict();
    const svc = new ConflictService(local, direct());
    const [item] = await svc.list();

    // Retrying without fixing anything is safe: the cloud refuses again and nothing is overwritten.
    expect(await svc.retry(item.id)).toMatchObject({ status: 'OK', requeued: 1 });
    expect(await pushRun()).toMatchObject({ status: 'PARKED' });
    expect((await one(cloud, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Cloud name');

    // The cloud row goes back to what the desktop based its edit on (the manual fix), then retry succeeds.
    await cloud.query(`UPDATE "Category" SET "name" = 'Panels' WHERE "id" = 'c1'`);
    const [again] = await svc.list();
    expect(await svc.retry(again.id)).toMatchObject({ status: 'OK', requeued: 1 });
    expect(await pushRun()).toMatchObject({ status: 'OK' });
    expect((await one(cloud, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Desktop name');
    expect(await svc.count()).toBe(0);
  });

  it('only the refused change carries the error; the rest of the batch is parked with it', async () => {
    await new SnapshotLoader(local, direct()).bootstrap();
    const c = await local.connect();
    await c.query('BEGIN');
    await c.query(`UPDATE "Category" SET "name" = 'Desktop name' WHERE "id" = 'c1'`);
    await c.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('c_new','Brand new','${TENANT}')`);
    await c.query('COMMIT');
    c.release();
    await cloud.query(`UPDATE "Category" SET "name" = 'Cloud name' WHERE "id" = 'c1'`);
    expect(await pushRun()).toMatchObject({ status: 'PARKED' });

    const [item] = await new ConflictService(local, direct()).list();
    expect(item.changes.map((x) => [x.rowId, x.refused])).toEqual([
      ['c1', true],
      ['c_new', false],
    ]);
    // Keep cloud drops BOTH (the batch is all-or-nothing), and the unpushed insert disappears from the desktop.
    expect(await new ConflictService(local, direct()).keepCloud(item.id)).toMatchObject({ status: 'OK', discarded: 2 });
    expect(Number((await one(local, `SELECT count(*) n FROM "Category" WHERE "id" = 'c_new'`)).n)).toBe(0);
    expect((await one(local, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Cloud name');
  });

  it('a cloud-deleted row: Keep cloud removes it on the desktop too', async () => {
    await new SnapshotLoader(local, direct()).bootstrap();
    await addClient('rZ_Client', 'rZ_Addr');
    await runCycle(local, direct(), 'dev1'); // the desktop learns about the client
    await local.query(`UPDATE "Client" SET "name" = 'Edited offline' WHERE "id" = 'rZ_Client'`);
    await cloud.query(`DELETE FROM "Client" WHERE "id" = 'rZ_Client'`);
    expect(await pushRun()).toMatchObject({ status: 'PARKED' });

    const svc = new ConflictService(local, direct());
    const [item] = await svc.list();
    expect(item.changes[0]).toMatchObject({ table: 'Client', rowId: 'rZ_Client', cloudRow: null });
    expect(await svc.keepCloud(item.id)).toMatchObject({ status: 'OK' });
    expect(Number((await one(local, `SELECT count(*) n FROM "Client" WHERE "id" = 'rZ_Client'`)).n)).toBe(0);
    expect(await runCycle(local, direct(), 'dev1')).toMatchObject({ outcome: 'OK' });
    await expectParity('after cloud-deleted row');
  });

  it('CASCADE_LOSS: shown as such, Keep cloud brings the client and its address back, and the online-created address arrives', async () => {
    await addClient('rX_Client', 'rX_Addr');
    await new SnapshotLoader(local, direct()).bootstrap();
    await addClient('rY_Client', 'rY_Addr');
    await cloud.query(`UPDATE "ClientAddress" SET "clientId" = 'rX_Client' WHERE "id" = 'rY_Addr'`);
    await cloud.query(`DELETE FROM "Client" WHERE "id" = 'rY_Client'`);
    await local.query(`DELETE FROM "Client" WHERE "id" = 'rX_Client'`);
    expect(await pushRun()).toMatchObject({ status: 'PARKED' });

    const svc = new ConflictService(local, direct());
    const [item] = await svc.list();
    expect(item.kind).toBe('CASCADE_LOSS');
    expect(item.changes.map((x) => x.table).sort()).toEqual(['Client', 'ClientAddress']); // the delete and its local cascade
    expect(item.changes.every((x) => x.cloudRow !== null)).toBe(true);

    expect(await svc.keepCloud(item.id)).toMatchObject({ status: 'OK', discarded: 2 });
    expect(Number((await one(local, `SELECT count(*) n FROM "Client" WHERE "id" = 'rX_Client'`)).n)).toBe(1);
    expect(await runCycle(local, direct(), 'dev1')).toMatchObject({ outcome: 'OK' });
    expect(Number((await one(local, `SELECT count(*) n FROM "ClientAddress" WHERE "id" = 'rY_Addr'`)).n)).toBe(1);
    expect(Number((await one(cloud, `SELECT count(*) n FROM "ClientAddress" WHERE "id" = 'rY_Addr'`)).n)).toBe(1);
    await expectParity('after cascade conflict');
  });

  it('refuses unknown, malformed and already-resolved ids without touching anything', async () => {
    await parkedCategoryConflict();
    const svc = new ConflictService(local, direct());
    for (const id of ['999999', 'abc', '1; DROP TABLE "SyncChange"', '', '-1']) {
      expect(await svc.keepCloud(id)).toEqual({ status: 'NOT_FOUND' });
      expect(await svc.retry(id)).toEqual({ status: 'NOT_FOUND' });
    }
    expect(await svc.count()).toBe(1);
    const [item] = await svc.list();
    expect(await svc.keepCloud(item.id)).toMatchObject({ status: 'OK' });
    expect(await svc.keepCloud(item.id)).toEqual({ status: 'NOT_FOUND' }); // already resolved
    expect(await svc.retry(item.id)).toEqual({ status: 'NOT_FOUND' });
  });

  it('an automatic cycle pushes, pulls, keeps going past a parked batch, and never loads a snapshot', async () => {
    await parkedCategoryConflict();
    await cloud.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('online_cat','Online','${TENANT}')`);
    const r = await runCycle(local, direct(), 'dev1');
    expect(r.outcome).toBe('OK');
    expect(r.detail).toMatchObject({ push: { status: 'BLOCKED' }, pull: { status: 'OK' } });
    expect(Number((await one(local, `SELECT count(*) n FROM "Category" WHERE "id" = 'online_cat'`)).n)).toBe(1);
    expect((await one(local, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Desktop name'); // not overwritten

    // Before any snapshot: the cycle does nothing destructive.
    const fresh = await cluster.pair();
    try {
      const rr = await runCycle(fresh.local, { ...direct(), schema: () => schemaFingerprint(fresh.cloud) }, 'dev2');
      expect(rr.detail).toMatchObject({ pull: { status: 'NO_SNAPSHOT' } });
      expect(Number((await fresh.local.query(`SELECT count(*) n FROM "Category"`)).rows[0].n)).toBeGreaterThan(0);
    } finally {
      await fresh.cloud.end();
      await fresh.local.end();
    }
  });

  it('reports OFFLINE (and changes nothing) when the cloud cannot be reached', async () => {
    await new SnapshotLoader(local, direct()).bootstrap();
    await local.query(`UPDATE "Category" SET "name" = 'Offline edit' WHERE "id" = 'c1'`);
    const down = { ...direct(), schema: async () => Promise.reject(new Error('ECONNREFUSED')) };
    const r = await runCycle(local, down, 'dev1');
    expect(r.outcome).toBe('OFFLINE');
    expect(Number((await one(local, `SELECT count(*) n FROM "SyncChange" WHERE "status" = 'PENDING'`)).n)).toBe(1);
    // Reconnected: the same cycle now delivers it.
    expect(await runCycle(local, direct(), 'dev1')).toMatchObject({ outcome: 'OK' });
    expect((await one(cloud, `SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).name).toBe('Offline edit');
  });
});
