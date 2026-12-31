/**
 * What the desktop must never lose: records when the cloud is asked for many at
 * once, and its copy or unsent work when a download fails or work arrives midway.
 */
import type { Pool } from 'pg';
import { applyBatch, appliedBatchIds } from './apply';
import { runCycle } from './cycle';
import { readFeed, readRows } from './feed';
import type { FileTransport } from './files';
import { PullClient } from './pull-client';
import { schemaFingerprint } from './schema-fingerprint';
import { SnapshotService } from './snapshot';
import { SnapshotLoader } from './snapshot-loader';
import { getState, STATE } from './sync-state';
import { pgAvailable, TENANT, TestCluster } from './test-harness';
import { CloudError, PullTransport, SyncTransport } from './types';

const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(240_000);

d('offline sync: nothing is lost', () => {
  const cluster = new TestCluster();
  let cloud: Pool;
  let local: Pool;
  const direct = (): PullTransport => ({
    schema: () => schemaFingerprint(cloud),
    snapshot: () => new SnapshotService(cloud).stream(TENANT),
    feed: (r) => readFeed(cloud, TENANT, r),
    rows: (items) => readRows(cloud, TENANT, items),
  });
  const count = async (db: Pool, sql: string) => Number((await db.query(`SELECT count(*) n FROM ${sql}`)).rows[0].n);
  const complete = async () => (await getState(local, [STATE.snapshotComplete]))[STATE.snapshotComplete];

  beforeAll(async () => {
    await cluster.start();
  });
  afterAll(async () => {
    await cluster.stop();
  });
  beforeEach(async () => {
    ({ cloud, local } = await cluster.pair());
    cloud.on('error', () => undefined);
    local.on('error', () => undefined);
  });
  afterEach(async () => {
    await cloud.end();
    await local.end();
  });

  it('keeps every record when more than 1000 are settled at once', async () => {
    await cloud.query(
      `INSERT INTO "Category" ("id","name","tenantId") SELECT 'many'||g, 'Many '||g, '${TENANT}' FROM generate_series(1,1005) g`,
    );
    await new SnapshotLoader(local, direct()).bootstrap();
    const items = (await local.query(`SELECT "id" FROM "Category" WHERE "id" LIKE 'many%'`)).rows.map((r) => ({ table: 'Category', rowId: r.id }));
    await new PullClient(local, direct()).applyCurrent(items);
    expect(await count(local, `"Category" WHERE "id" LIKE 'many%'`)).toBe(1005);
    // A request too big to answer in full is refused, never answered in part.
    await expect(readRows(cloud, TENANT, [{ table: 'Category', ids: items.map((i) => i.rowId) }])).rejects.toThrow('at once');
  });

  it('keeps the copy it has when a fresh download breaks off', async () => {
    await new SnapshotLoader(local, direct()).bootstrap();
    const before = await count(local, '"Product"');
    const broken: PullTransport = {
      ...direct(),
      snapshot: async function* () {
        const lines: string[] = [];
        for await (const l of direct().snapshot()) lines.push(l);
        yield* lines.slice(0, 3);
        throw new Error('connection reset');
      },
    };
    expect(await new SnapshotLoader(local, broken).bootstrap()).toMatchObject({ status: 'FAILED' });
    expect(await count(local, '"Product"')).toBe(before);
    expect(await complete()).toBe('true');
  });

  it('keeps work saved while the download was running', async () => {
    await new SnapshotLoader(local, direct()).bootstrap();
    const busy: PullTransport = {
      ...direct(),
      snapshot: async function* () {
        for await (const l of direct().snapshot()) yield l;
        await local.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('midway','Typed meanwhile','${TENANT}')`);
      },
    };
    expect(await new SnapshotLoader(local, busy).bootstrap()).toMatchObject({ status: 'UNSENT_CHANGES' });
    expect(await count(local, `"Category" WHERE "id" = 'midway'`)).toBe(1);
    expect(await count(local, `"SyncChange" WHERE "status" <> 'SENT'`)).toBe(1);
  });

  it('says why the cloud refused, still brings its changes down, and keeps the work to send', async () => {
    await new SnapshotLoader(local, direct()).bootstrap();
    await local.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('queued','Queued','${TENANT}')`);
    const failing = (status: number): SyncTransport & PullTransport => ({
      ...direct(),
      applied: (ids) => appliedBatchIds(cloud, TENANT, ids),
      push: async () => {
        throw new CloudError(status);
      },
    });

    await cloud.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('fromweb','From the website','${TENANT}')`);
    expect(await runCycle(local, failing(500), 'pc1')).toMatchObject({ outcome: 'ERROR', error: 'SERVER_ERROR' });
    expect(await count(local, `"Category" WHERE "id" = 'fromweb'`)).toBe(1);
    expect(await runCycle(local, failing(401), 'pc1')).toMatchObject({ outcome: 'ERROR', error: 'SIGN_IN' });
    expect(await runCycle(local, failing(503), 'pc1')).toMatchObject({ outcome: 'OFFLINE' });
    expect(await count(local, `"SyncChange" WHERE "status" = 'PENDING'`)).toBe(1);

    // Once it answers again the same work goes up.
    const working: SyncTransport & PullTransport = { ...failing(500), push: (b) => applyBatch(cloud, TENANT, b) };
    expect(await runCycle(local, working, 'pc1')).toMatchObject({ outcome: 'OK' });
    expect(await count(cloud, `"Category" WHERE "id" = 'queued'`)).toBe(1);
  });

  it('sends a picture before the records that show it, and keeps both if it cannot', async () => {
    await new SnapshotLoader(local, direct()).bootstrap();
    const here = '/api/uploads/17-ab.png';
    const there = 'https://files.example/uploads/17-ab.png';
    await local.query(`UPDATE "Product" SET "imageUrl" = '${here}' WHERE "id" = 'p1'`);
    const sent: string[] = [];
    const transport = (fail: boolean): SyncTransport & PullTransport & FileTransport => ({
      ...direct(),
      applied: (ids) => appliedBatchIds(cloud, TENANT, ids),
      push: (b) => applyBatch(cloud, TENANT, b),
      sendFile: async (name) => {
        if (fail) throw new CloudError(500);
        sent.push(name);
        return { url: there };
      },
    });
    const read = async () => Buffer.from('picture');

    expect(await runCycle(local, transport(true), 'pc1', read)).toMatchObject({ outcome: 'ERROR', error: 'SERVER_ERROR' });
    expect(await count(cloud, `"Product" WHERE "imageUrl" IS NOT NULL`)).toBe(0);
    expect(await runCycle(local, transport(false), 'pc1', read)).toMatchObject({ outcome: 'OK' });
    expect(sent).toEqual(['17-ab.png']);
    expect(await count(cloud, `"Product" WHERE "id" = 'p1' AND "imageUrl" = '${there}'`)).toBe(1);
    expect(await count(local, `"Product" WHERE "id" = 'p1' AND "imageUrl" = '${there}'`)).toBe(1);
    expect(await count(local, `"SyncChange" WHERE "status" <> 'SENT'`)).toBe(0);
  });
});
