import type { Pool } from 'pg';
import { weightedAverageCost } from '../../common/costing';
import { applyBatch, appliedBatchIds } from './apply';
import { schemaFingerprint } from './schema-fingerprint';
import { SyncClient } from './sync-client';
import { PushResult, SyncBatch, SyncTransport } from './types';
import { createAndReceivePo, pgAvailable, TENANT, TestCluster } from './test-harness';

/** Phase 1: counters as deltas, decimals as strings, cloud-derived cost. Real Postgres 17. */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(120_000);

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;
const DEVICE = 'dev1';

function direct(spy?: (b: SyncBatch) => void): SyncTransport {
  return {
    schema: () => schemaFingerprint(cloud),
    applied: (ids) => appliedBatchIds(cloud, TENANT, ids),
    push: (b): Promise<PushResult> => {
      spy?.(b);
      return applyBatch(cloud, TENANT, b);
    },
  };
}

const one = async (db: Pool, sql: string) => (await db.query(sql)).rows[0];
const cost = async (db: Pool) => Number((await one(db, `SELECT "costPrice" c FROM "Product" WHERE id='p1'`)).c);
const qty = async (db: Pool) => Number((await one(db, `SELECT "quantity" q FROM "StockLevel" WHERE id='sl1'`)).q);

d('offline sync, phase 1', () => {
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
  });
  afterEach(async () => {
    await Promise.allSettled([cloud.end(), local.end()]);
  });

  /** Both sides hold 10 units at cost 101, in sync, as after an earlier sync. */
  async function baseline() {
    await createAndReceivePo(local, 1, 10, 101);
    expect((await new SyncClient(local, direct(), DEVICE).run()).status).toBe('OK');
    expect(await qty(cloud)).toBe(10);
    expect(await cost(cloud)).toBe(101);
  }

  describe('counters as deltas', () => {
    it('keeps a sale made in the cloud while the desktop was offline', async () => {
      await baseline();
      await createAndReceivePo(local, 2, 10, 111); // offline: 10 -> 20 on hand
      await cloud.query(`UPDATE "StockLevel" SET "quantity" = 7 WHERE id='sl1'`); // cloud sold 3

      const res = await new SyncClient(local, direct(), DEVICE).run();
      expect(res.status).toBe('OK'); // Phase 0 parked this as CLOUD_CHANGED
      expect(await qty(cloud)).toBe(17); // 7 + 10 received, not overwritten with 20
      expect(await one(cloud, `SELECT count(*)::int n FROM "SyncConflict"`)).toEqual({ n: 0 });
    });

    it('still parks a change to a non-counter column made in both places', async () => {
      await baseline();
      await local.query(`UPDATE "Product" SET "name" = 'Renamed offline' WHERE id='p1'`);
      await cloud.query(`UPDATE "Product" SET "name" = 'Renamed online' WHERE id='p1'`);

      const res = await new SyncClient(local, direct(), DEVICE).run();
      expect(res.status).toBe('PARKED');
      expect((await one(cloud, `SELECT name FROM "Product" WHERE id='p1'`)).name).toBe('Renamed online');
    });

    it('refuses a total that would go negative instead of clamping it', async () => {
      await baseline();
      await local.query(`UPDATE "StockLevel" SET "quantity" = "quantity" - 5 WHERE id='sl1'`); // offline sale of 5
      await cloud.query(`UPDATE "StockLevel" SET "quantity" = 2 WHERE id='sl1'`); // cloud sold 8

      const res = await new SyncClient(local, direct(), DEVICE).run();
      expect(res.status).toBe('PARKED');
      expect(await qty(cloud)).toBe(2); // whole batch rolled back
      expect((await one(cloud, `SELECT reason FROM "SyncConflict"`)).reason).toBe('INVARIANT');
    });
  });

  describe('decimals as strings', () => {
    it('sends numbers as text and keeps every digit', async () => {
      const pushed: SyncBatch[] = [];
      await local.query(
        `INSERT INTO "PurchaseOrder" ("id","number","supplierId","warehouseId","createdById","tenantId","total","subtotal","status")
         VALUES ('big','PO-BIG','s1','w1','u1',$1,9999999999.99,9999999999.99,'DRAFT')`,
        [TENANT],
      );
      expect((await new SyncClient(local, direct((b) => pushed.push(b)), DEVICE).run()).status).toBe('OK');
      expect(typeof pushed[0].changes[0].newRow!['total']).toBe('string');
      expect(pushed[0].changes[0].newRow!['total']).toBe('9999999999.99');
      expect((await one(cloud, `SELECT "total"::text t FROM "PurchaseOrder" WHERE id='big'`)).t).toBe('9999999999.99');
    });
  });

  describe('Product.costPrice is derived in the cloud, never copied', () => {
    it('averages the desktop receipt against the CLOUD stock and cost', async () => {
      await baseline();
      await createAndReceivePo(local, 2, 10, 111, true);
      expect(await cost(local)).toBe(106); // desktop: (10*101 + 10*111) / 20
      await cloud.query(`UPDATE "StockLevel" SET "quantity" = 7 WHERE id='sl1'`);

      expect((await new SyncClient(local, direct(), DEVICE).run()).status).toBe('OK');
      const expected = weightedAverageCost({ onHand: 7, oldCost: 101, receivedQty: 10, receivedUnitCost: 111 });
      expect(expected).toBe(106.88);
      expect(await cost(cloud)).toBe(expected); // not the desktop's 106
      // the cost-history line describes the cloud's averaging, not the desktop's
      const h = await one(cloud, `SELECT "oldCostPrice"::float8 o, "newCostPrice"::float8 n FROM "PriceHistory" WHERE id='ph2'`);
      expect(h).toEqual({ o: 101, n: expected });
    });

    it('treats a cloud stock of zero or below as nothing on hand (no skewed average, no divide by zero)', async () => {
      await baseline();
      await createAndReceivePo(local, 2, 10, 111);
      await cloud.query(`UPDATE "StockLevel" SET "quantity" = -5 WHERE id='sl1'`); // oversold in the cloud

      expect((await new SyncClient(local, direct(), DEVICE).run()).status).toBe('OK');
      expect(await cost(cloud)).toBe(111); // inbound cost adopted outright
      expect(await qty(cloud)).toBe(5); // -5 + 10
    });

    it('applies a plain cost edit (no stock received) like any other column', async () => {
      await baseline();
      await local.query(`UPDATE "Product" SET "costPrice" = 120 WHERE id='p1'`);
      expect((await new SyncClient(local, direct(), DEVICE).run()).status).toBe('OK');
      expect(await cost(cloud)).toBe(120);
    });
  });

  describe('schema fingerprint', () => {
    it('changes when only a column type changes', async () => {
      const before = await schemaFingerprint(cloud);
      await cloud.query(`ALTER TABLE "Product" ALTER COLUMN "costPrice" TYPE DECIMAL(14,4)`);
      expect(await schemaFingerprint(cloud)).not.toBe(before);
    });
  });
});
