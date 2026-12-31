/** The sync history is only kept for a while: nothing may be silently lost when it goes. */
import type { Pool } from 'pg';
import { FeedExpiredError, pruneFeed, readFeed, readRows } from './feed';
import { runCycle } from './cycle';
import { applyBatch, appliedBatchIds } from './apply';
import { schemaFingerprint } from './schema-fingerprint';
import { SnapshotService } from './snapshot';
import { SnapshotLoader } from './snapshot-loader';
import { PullClient } from './pull-client';
import { PullTransport, SyncTransport } from './types';
import { OTHER_TENANT, pgAvailable, TENANT, TestCluster } from './test-harness';

const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(120_000);

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;

const transport = (): SyncTransport & PullTransport => ({
  schema: () => schemaFingerprint(cloud),
  applied: (ids) => appliedBatchIds(cloud, TENANT, ids),
  push: (b) => applyBatch(cloud, TENANT, b),
  snapshot: () => new SnapshotService(cloud).stream(TENANT),
  feed: (r) => readFeed(cloud, TENANT, r),
  rows: (items) => readRows(cloud, TENANT, items),
});

const count = async (db: Pool, sql: string) => (await db.query(`SELECT count(*)::int n FROM ${sql}`)).rows[0].n as number;
const name = async (db: Pool) => (await db.query(`SELECT name FROM "Product" WHERE id='p1'`)).rows[0].name as string;
const rename = (db: Pool, to: string) => db.query(`UPDATE "Product" SET "name" = $1 WHERE id='p1'`, [to]);
const age = (db: Pool, table: string, days: number) => db.query(`UPDATE "${table}" SET "createdAt" = now() - make_interval(days => $1)`, [days]);
const cursor = async () => (await local.query(`SELECT "value" FROM "SyncState" WHERE "key" = 'pull.cursor'`)).rows[0].value as string;

d('sync history cleanup', () => {
  beforeAll(async () => {
    await cluster.start();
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
    await new SnapshotLoader(local, transport()).bootstrap();
  });
  afterEach(async () => {
    await Promise.allSettled([cloud.end(), local.end()]);
  });

  // Change numbers gain a digit as they grow: sorted as text, 1000 would come before 999.
  it('sends changes in number order across pages, so none is skipped or applied out of turn', async () => {
    await cloud.query(`SELECT setval(pg_get_serial_sequence('"SyncFeed"', 'seq'), 990)`);
    await rename(cloud, 'First');
    await cloud.query(
      `INSERT INTO "Supplier" ("id","name","tenantId") SELECT 'n' || g, 'Supplier ' || g, $1 FROM generate_series(1, 30) g`,
      [TENANT],
    );
    await rename(cloud, 'Last');

    expect(await new PullClient(local, transport(), 7).pull()).toMatchObject({ status: 'OK' });
    expect(await count(local, `"Supplier" WHERE id LIKE 'n%'`)).toBe(30);
    expect(await name(local)).toBe('Last');
  });

  it('keeps recent history, and a PC that already has the old history carries on', async () => {
    await rename(cloud, 'Seen');
    expect((await runCycle(local, transport(), 'dev1')).outcome).toBe('OK');
    expect(await pruneFeed(cloud)).toBe(0);

    await age(cloud, 'SyncFeed', 91);
    expect(await pruneFeed(cloud)).toBeGreaterThan(0);
    await rename(cloud, 'Later');
    expect((await runCycle(local, transport(), 'dev1')).detail).toMatchObject({ pull: { status: 'OK' } });
    expect(await name(local)).toBe('Later');
  });

  it('tells a PC that missed deleted history, after sending its own changes, and a fresh copy fixes it', async () => {
    await rename(cloud, 'Missed');
    await age(cloud, 'SyncFeed', 91);
    await pruneFeed(cloud);
    await local.query(`INSERT INTO "Supplier" ("id","name","tenantId") VALUES ('s9','Made offline',$1)`, [TENANT]);

    const report = await runCycle(local, transport(), 'dev1');
    expect(report.detail).toMatchObject({ pull: { status: 'EXPIRED' } });
    expect(await count(cloud, `"Supplier" WHERE id='s9'`)).toBe(1);
    expect(await name(local)).toBe('Panel 400W'); // untouched until the fresh copy
    expect((await new SnapshotLoader(local, transport()).bootstrap()).status).toBe('OK');
    expect(await name(local)).toBe('Missed');
    expect((await runCycle(local, transport(), 'dev1')).detail).toMatchObject({ pull: { status: 'OK' } });
  });

  it('remembers one mark per store, never sends it, and leaves other stores alone', async () => {
    const from = await cursor();
    for (const to of ['One', 'Two']) {
      await rename(cloud, to);
      await age(cloud, 'SyncFeed', 91);
      await pruneFeed(cloud);
    }
    expect(await count(cloud, `"SyncFeed" WHERE "table" = '_pruned'`)).toBe(1);
    await expect(readFeed(cloud, TENANT, { cursor: from })).rejects.toThrow(FeedExpiredError);
    expect((await readFeed(cloud, OTHER_TENANT, { cursor: from })).changes).toEqual([]);
    expect((await readFeed(cloud, TENANT, { cursor: '999999999' })).changes).toEqual([]);
  });

  it('drops changes a PC sent long ago, and never ones still waiting', async () => {
    await rename(local, 'Sent');
    await runCycle(local, transport(), 'dev1');
    await age(local, 'SyncChange', 31);
    await rename(local, 'Waiting');
    await local.query(`UPDATE "SyncChange" SET "status" = 'PARKED', "createdAt" = now() - interval '31 days' WHERE "status" = 'PENDING'`);
    await runCycle(local, transport(), 'dev1');
    expect(await count(local, `"SyncChange" WHERE "status" = 'SENT'`)).toBe(0);
    expect(await count(local, `"SyncChange" WHERE "status" = 'PARKED'`)).toBe(1);
  });
});
