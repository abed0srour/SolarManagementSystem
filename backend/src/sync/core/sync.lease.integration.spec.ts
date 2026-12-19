import { Pool } from 'pg';
import { NumberingService } from '../../common/numbering.service';
import { runAsTenant } from '../../common/tenant-context';
import { grantLease, LeaseInputError, overflowPrefixFor, refillLeases, takeNumber } from './lease';
import { onLeaseLow } from './lease-signal';
import { pgAvailable, OTHER_TENANT, TENANT, TestCluster } from './test-harness';
import { LeaseRequest, LeaseTransport } from './types';

/** The test device's own overflow prefix (its device id is 'dev1'). */
const DP = overflowPrefixFor('dev1');

/** Document-number blocks (NumberLease), real Postgres 17: reserve, use, run out, retry, crash. */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(120_000);

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;
let localName = '';

const one = async (db: Pool, sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const seqNext = async (db: Pool, tenant = TENANT, entity = 'INVOICE') =>
  Number((await one(db, `SELECT "nextNumber" n FROM "NumberSequence" WHERE "tenantId"=$1 AND entity=$2`, [tenant, entity])).n);
const req = (requestId: string, count = 40, entity = 'INVOICE'): LeaseRequest => ({ requestId, deviceId: 'dev1', items: [{ entity, count }] });

/** Run one function inside one transaction on the local database, like a document save does. */
async function inTx<T>(db: Pool, fn: (q: { query: Pool['query'] }) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c as never);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
const take = (entity = 'INVOICE') => inTx(local, (q) => takeNumber(q as never, TENANT, entity));

/** The desktop talks to the cloud through this; tests can make it fail or lose the reply. */
const toCloud = (hooks: { failBefore?: boolean; loseReply?: boolean; log?: LeaseRequest[] } = {}): LeaseTransport => ({
  lease: async (r) => {
    hooks.log?.push(r);
    if (hooks.failBefore) throw new Error('offline');
    const res = await grantLease(cloud, TENANT, r);
    if (hooks.loseReply) throw new Error('connection reset');
    return res;
  },
});

d('document-number blocks', () => {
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
    localName = p.localName;
    cloud.on('error', () => undefined);
    local.on('error', () => undefined);
    // Both sides have the store's counters (pull-only table); the desktop finished its snapshot.
    for (const db of [cloud, local]) {
      await db.query(
        `INSERT INTO "NumberSequence" ("id","tenantId","entity","prefix","nextNumber","padding") VALUES
           ('ns1',$1,'INVOICE','INV-',1,5), ('ns2',$1,'PAYMENT','PAY-',1,5), ('ns3',$2,'INVOICE','B-',1,4)`,
        [TENANT, OTHER_TENANT],
      );
    }
    await local.query(
      `INSERT INTO "SyncState" ("key","value") VALUES ('snapshot.complete','true'),('snapshot.tenantId',$1),('deviceId','dev1')`,
      [TENANT],
    );
  });
  afterEach(async () => {
    await Promise.allSettled([cloud.end(), local.end()]);
  });

  describe('cloud: reserving a block', () => {
    it('moves the counter by the block size and returns the block', async () => {
      const r = await grantLease(cloud, TENANT, req('r1', 40));
      expect(r).toEqual({ grants: [{ entity: 'INVOICE', rangeStart: 1, rangeEnd: 40 }], missing: [] });
      expect(await seqNext(cloud)).toBe(41); // the website's next invoice is INV-00041
    });

    it('gives concurrent requests blocks that never overlap', async () => {
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => grantLease(cloud, TENANT, req(`c${i}`, 40))));
      const ranges = results.map((r) => r.grants[0]).sort((a, b) => a.rangeStart - b.rangeStart);
      ranges.forEach((g, i) => {
        expect(g.rangeEnd - g.rangeStart).toBe(39);
        if (i > 0) expect(g.rangeStart).toBe(ranges[i - 1].rangeEnd + 1); // back to back: no overlap, no gap
      });
      expect(ranges[0].rangeStart).toBe(1);
      expect(await seqNext(cloud)).toBe(321);
    });

    it('does not collide with the website still numbering one at a time', async () => {
      await cloud.query(`UPDATE "NumberSequence" SET "nextNumber" = "nextNumber" + 1 WHERE id='ns1'`); // website issued INV-00001
      const r = await grantLease(cloud, TENANT, req('w1', 5));
      expect(r.grants[0]).toEqual({ entity: 'INVOICE', rangeStart: 2, rangeEnd: 6 });
      await cloud.query(`UPDATE "NumberSequence" SET "nextNumber" = "nextNumber" + 1 WHERE id='ns1'`); // website issued INV-00007
      expect(await seqNext(cloud)).toBe(8);
    });

    it('answers a repeated request id with the same block and moves nothing', async () => {
      const a = await grantLease(cloud, TENANT, req('same', 40));
      const b = await grantLease(cloud, TENANT, req('same', 40));
      expect(b).toEqual(a);
      expect(await seqNext(cloud)).toBe(41);
      expect(await one(cloud, `SELECT count(*)::int n FROM "SyncNumberGrant"`)).toEqual({ n: 1 });
    });

    it('survives the same request id arriving many times at once', async () => {
      const results = await Promise.all(Array.from({ length: 6 }, () => grantLease(cloud, TENANT, req('burst', 40))));
      for (const r of results) expect(r).toEqual(results[0]);
      expect(await seqNext(cloud)).toBe(41);
    });

    it('keeps stores apart and reports entities that have no counter', async () => {
      const r = await grantLease(cloud, OTHER_TENANT, { requestId: 'o1', deviceId: 'x', items: [{ entity: 'INVOICE', count: 3 }, { entity: 'NOPE', count: 3 }] });
      expect(r).toEqual({ grants: [{ entity: 'INVOICE', rangeStart: 1, rangeEnd: 3 }], missing: ['NOPE'] });
      expect(await seqNext(cloud, TENANT)).toBe(1); // the other store's counter did not move
      expect(await seqNext(cloud, OTHER_TENANT)).toBe(4);
    });

    it('rejects nonsense requests', async () => {
      await expect(grantLease(cloud, TENANT, req('bad', 0))).rejects.toThrow(LeaseInputError);
      await expect(grantLease(cloud, TENANT, req('bad', 101))).rejects.toThrow(LeaseInputError);
      await expect(grantLease(cloud, TENANT, req('', 5))).rejects.toThrow(LeaseInputError);
      await expect(grantLease(cloud, TENANT, { requestId: 'd', deviceId: 'x', items: [{ entity: 'INVOICE', count: 1 }, { entity: 'INVOICE', count: 1 }] })).rejects.toThrow(LeaseInputError);
      expect(await seqNext(cloud)).toBe(1);
    });

    it('reserves several entities in one request, all or nothing', async () => {
      const r = await grantLease(cloud, TENANT, { requestId: 'm', deviceId: 'x', items: [{ entity: 'INVOICE', count: 4 }, { entity: 'PAYMENT', count: 4 }] });
      expect(r.grants.map((g) => g.entity)).toEqual(['INVOICE', 'PAYMENT']);
      // Force the second statement to fail: nothing from the first may stay reserved.
      await cloud.query(`ALTER TABLE "SyncNumberGrant" ADD CONSTRAINT boom CHECK ("entity" <> 'PAYMENT' OR "requestId" = 'm')`);
      await expect(grantLease(cloud, TENANT, { requestId: 'n', deviceId: 'x', items: [{ entity: 'INVOICE', count: 4 }, { entity: 'PAYMENT', count: 4 }] })).rejects.toThrow();
      expect(await seqNext(cloud)).toBe(5);
      expect(await seqNext(cloud, TENANT, 'PAYMENT')).toBe(5);
    });
  });

  describe('desktop: refilling blocks', () => {
    it('fetches the first blocks for every entity right after the snapshot', async () => {
      const res = await refillLeases(local, toCloud());
      expect(res).toEqual({ status: 'OK', granted: 2 }); // INVOICE and PAYMENT of this store; not the other store's
      expect(await one(local, `SELECT count(*)::int n FROM "NumberLease"`)).toEqual({ n: 2 });
      expect(await seqNext(cloud, TENANT, 'PAYMENT')).toBe(41);
      expect(await one(local, `SELECT count(*)::int n FROM "SyncState" WHERE "key"='lease.pending'`)).toEqual({ n: 0 });
    });

    it('does nothing while enough numbers remain, and refills at 10 or fewer', async () => {
      await refillLeases(local, toCloud());
      expect(await refillLeases(local, toCloud())).toEqual({ status: 'OK', granted: 0 });
      for (let i = 0; i < 29; i++) await take(); // 11 left
      expect(await refillLeases(local, toCloud())).toEqual({ status: 'OK', granted: 0 });
      await take(); // 10 left
      expect(await refillLeases(local, toCloud())).toEqual({ status: 'OK', granted: 1 });
      const left = await one(local, `SELECT sum("rangeEnd"-"nextValue"+1)::int n FROM "NumberLease" WHERE entity='INVOICE'`);
      expect(left.n).toBe(50); // 10 old + 40 new
    });

    it('does nothing before the snapshot is complete', async () => {
      await local.query(`UPDATE "SyncState" SET value='false' WHERE key='snapshot.complete'`);
      expect(await refillLeases(local, toCloud())).toMatchObject({ status: 'SKIPPED', granted: 0 });
    });

    it('stays quiet and keeps its request when the cloud cannot be reached', async () => {
      const log: LeaseRequest[] = [];
      const res = await refillLeases(local, toCloud({ failBefore: true, log }));
      expect(res).toMatchObject({ status: 'OFFLINE', granted: 0 });
      expect(await seqNext(cloud)).toBe(1);
      const again = await refillLeases(local, toCloud({ log }));
      expect(again).toEqual({ status: 'OK', granted: 2 });
      expect(log[1].requestId).toBe(log[0].requestId); // same request, not a new one
    });

    it('a lost reply wastes nothing: the retry gets the same blocks', async () => {
      const log: LeaseRequest[] = [];
      expect(await refillLeases(local, toCloud({ loseReply: true, log }))).toMatchObject({ status: 'OFFLINE' });
      expect(await seqNext(cloud)).toBe(41); // the cloud did reserve
      expect(await one(local, `SELECT count(*)::int n FROM "NumberLease"`)).toEqual({ n: 0 }); // but the desktop never heard

      expect(await refillLeases(local, toCloud({ log }))).toEqual({ status: 'OK', granted: 2 });
      expect(log[1].requestId).toBe(log[0].requestId);
      expect(await seqNext(cloud)).toBe(41); // still one block, not two
      expect((await take()).number).toBe('INV-00001');
    });

    it('applying the same grant twice does not duplicate a block', async () => {
      await refillLeases(local, toCloud());
      const before = await one(local, `SELECT count(*)::int n FROM "NumberLease"`);
      await local.query(`INSERT INTO "SyncState" ("key","value") VALUES ('lease.pending',$1)`, [JSON.stringify(req('dup', 40))]);
      await grantLease(cloud, TENANT, req('dup', 40)); // new block on the cloud
      await refillLeases(local, toCloud()); // applies it once
      await local.query(`INSERT INTO "SyncState" ("key","value") VALUES ('lease.pending',$1)`, [JSON.stringify(req('dup', 40))]);
      await refillLeases(local, toCloud()); // same grant again
      expect((await one(local, `SELECT count(*)::int n FROM "NumberLease"`)).n).toBe(before.n + 1);
    });
  });

  describe('desktop: using numbers', () => {
    beforeEach(async () => {
      await refillLeases(local, toCloud());
    });

    it('numbers in order with the store prefix and padding', async () => {
      expect((await take()).number).toBe('INV-00001');
      expect((await take()).number).toBe('INV-00002');
      expect((await take('PAYMENT')).number).toBe('PAY-00001');
    });

    it('reports how many are left', async () => {
      expect((await take()).remaining).toBe(39);
    });

    it('never hands the same number to concurrent documents', async () => {
      const got = await Promise.all(Array.from({ length: 30 }, () => take()));
      const numbers = got.map((g) => g.number).sort();
      expect(new Set(numbers).size).toBe(30);
      expect(numbers[0]).toBe('INV-00001');
      expect(numbers[29]).toBe('INV-00030');
      expect(got.every((g) => !g.overflow)).toBe(true);
    });

    it('gives the number back when the document fails to save', async () => {
      await expect(
        inTx(local, async (q) => {
          expect((await takeNumber(q as never, TENANT, 'INVOICE')).number).toBe('INV-00001');
          throw new Error('invoice insert failed');
        }),
      ).rejects.toThrow('invoice insert failed');
      expect((await take()).number).toBe('INV-00001'); // not burned
    });

    it('does not write change records: blocks are device-local', async () => {
      const before = await one(local, `SELECT count(*)::int n FROM "SyncChange"`);
      await take();
      await refillLeases(local, toCloud());
      expect(await one(local, `SELECT count(*)::int n FROM "SyncChange"`)).toEqual(before);
    });

    it('uses a second block after the first is used up, without a gap', async () => {
      for (let i = 0; i < 31; i++) await take(); // 9 left
      await refillLeases(local, toCloud()); // block 41..80
      const rest: string[] = [];
      for (let i = 0; i < 12; i++) rest.push((await take()).number);
      expect(rest[8]).toBe('INV-00040');
      expect(rest[9]).toBe('INV-00041'); // continues into the next block
      expect(rest.every((n) => !n.startsWith(DP))).toBe(true);
    });
  });

  describe('running out offline', () => {
    it('gives each device its own prefix, stored once and never changed', async () => {
      expect(DP).toMatch(/^D[0-9A-F]{6}-$/);
      expect(overflowPrefixFor('dev1')).toBe(DP); // stable
      expect(overflowPrefixFor('dev2')).not.toBe(DP); // a second PC differs
      expect((await take()).number).toBe(`${DP}INV-00001`);
      const stored = await local.query(`SELECT "value" FROM "SyncState" WHERE "key" = 'lease.overflowPrefix'`);
      expect(stored.rows[0].value).toBe(DP);
    });

    it('two PCs that both run out offline never produce the same number', async () => {
      const a = overflowPrefixFor('pc-office');
      const b = overflowPrefixFor('pc-home');
      const nums = new Set<string>();
      for (const p of [a, b]) for (let i = 1; i <= 50; i++) nums.add(`${p}INV-${String(i).padStart(5, '0')}`);
      expect(nums.size).toBe(100);
    });

    it('keeps selling under the overflow prefix and never repeats a number', async () => {
      await grantLease(cloud, TENANT, req('tiny', 2)).then((g) =>
        local.query(
          `INSERT INTO "NumberLease" ("tenantId","entity","prefix","rangeStart","rangeEnd","nextValue","deviceId") VALUES ($1,'INVOICE','',$2,$3,$2,'dev1')`,
          [TENANT, g.grants[0].rangeStart, g.grants[0].rangeEnd],
        ),
      );
      const got: Awaited<ReturnType<typeof take>>[] = [];
      for (let i = 0; i < 5; i++) got.push(await take());
      expect(got.map((g) => g.number)).toEqual(['INV-00001', 'INV-00002', `${DP}INV-00001`, `${DP}INV-00002`, `${DP}INV-00003`]);
      expect(got.map((g) => g.overflow)).toEqual([false, false, true, true, true]);
    });

    it('goes back to real blocks as soon as the cloud grants one, and never reuses an overflow number', async () => {
      await take(); // no block at all yet: overflow
      expect((await take()).number).toBe(`${DP}INV-00002`);
      await refillLeases(local, toCloud());
      expect((await take()).number).toBe('INV-00001');
      expect((await take()).overflow).toBe(false);
    });

    it('overflow concurrency is also unique', async () => {
      const got = await Promise.all(Array.from({ length: 12 }, () => take()));
      expect(new Set(got.map((g) => g.number)).size).toBe(12);
    });

    it('can use another overflow prefix', async () => {
      await local.query(`INSERT INTO "SyncState" ("key","value") VALUES ('lease.overflowPrefix','LAP-')`);
      expect((await take()).number).toBe('LAP-INV-00001');
    });

    it('a number from a missing counter is an error, not a made-up number', async () => {
      await expect(take('NOPE')).rejects.toThrow(/No number sequence/);
    });
  });

  describe('NumberingService in desktop mode', () => {
    const fakePrisma = () => ({
      $transaction: (fn: (t: unknown) => Promise<unknown>) =>
        inTx(local, async (c) => fn({ $queryRawUnsafe: async (sql: string, ...p: unknown[]) => (await c.query(sql, p)).rows })),
    });
    let prev: string | undefined;
    beforeEach(async () => {
      prev = process.env.DESKTOP_MODE;
      process.env.DESKTOP_MODE = '1';
      await refillLeases(local, toCloud());
    });
    afterEach(() => {
      if (prev === undefined) delete process.env.DESKTOP_MODE;
      else process.env.DESKTOP_MODE = prev;
    });

    it('numbers through Prisma-style raw queries, with and without a caller transaction', async () => {
      const svc = new NumberingService(fakePrisma() as never);
      const a = await runAsTenant(TENANT, () => svc.next('INVOICE'));
      const c = await local.connect();
      await c.query('BEGIN');
      const tx = { $queryRawUnsafe: async (sql: string, ...p: unknown[]) => (await c.query(sql, p)).rows };
      const b = await runAsTenant(TENANT, () => svc.next('INVOICE', tx as never));
      await c.query('ROLLBACK'); // the caller's document failed
      c.release();
      const again = await runAsTenant(TENANT, () => svc.next('INVOICE'));
      expect([a, b, again]).toEqual(['INV-00001', 'INV-00002', 'INV-00002']);
    });

    it('asks for a refill when 10 or fewer are left', async () => {
      const svc = new NumberingService(fakePrisma() as never);
      let asked = 0;
      const off = onLeaseLow(() => asked++);
      for (let i = 0; i < 29; i++) await runAsTenant(TENANT, () => svc.next('INVOICE'));
      expect(asked).toBe(0); // 11 left
      await runAsTenant(TENANT, () => svc.next('INVOICE'));
      expect(asked).toBe(1); // 10 left
      off();
    });
  });

  // Last on purpose: it kills the database server.
  describe('crash', () => {
    it('a power cut in the middle of a document does not burn the number, and committed numbers stay used', async () => {
      await refillLeases(local, toCloud());
      expect((await take()).number).toBe('INV-00001'); // committed

      const open = await local.connect();
      open.on('error', () => undefined); // the server is about to be killed under it
      await open.query('BEGIN');
      expect((await takeNumber(open as never, TENANT, 'INVOICE')).number).toBe('INV-00002'); // never committed

      await cluster.crash();
      try {
        open.release(true);
        await local.end().catch(() => undefined);
        await cloud.end().catch(() => undefined);
      } finally {
        await cluster.boot();
      }
      local = new Pool(cluster.url(localName));
      local.on('error', () => undefined);
      cloud = new Pool(cluster.url(localName.replace('local_', 'cloud_')));
      cloud.on('error', () => undefined);

      expect((await take()).number).toBe('INV-00002');
      expect((await take()).number).toBe('INV-00003');
    }, 300_000); // recovery after a kill is slow when the other suites are hammering the disk
  });
});
