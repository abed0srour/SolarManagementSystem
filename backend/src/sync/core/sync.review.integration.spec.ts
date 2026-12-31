import type { Pool } from 'pg';
import { weightedAverageCost } from '../../common/costing';
import { applyBatch, appliedBatchIds } from './apply';
import { ConflictService } from './conflicts';
import { readFeed, readRows } from './feed';
import { schemaFingerprint } from './schema-fingerprint';
import { SnapshotLoader } from './snapshot-loader';
import { SnapshotService } from './snapshot';
import { SyncClient } from './sync-client';
import { PullTransport, SyncTransport } from './types';
import { createAndReceivePo, pgAvailable, TENANT, TestCluster } from './test-harness';

/** Cases where two sides that both look right add up to something wrong. Real Postgres 17. */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(240_000);

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;

const direct = (): SyncTransport & PullTransport => ({
  schema: () => schemaFingerprint(cloud),
  snapshot: () => new SnapshotService(cloud).stream(TENANT),
  feed: (r) => readFeed(cloud, TENANT, r),
  rows: (items) => readRows(cloud, TENANT, items),
  applied: (ids) => appliedBatchIds(cloud, TENANT, ids),
  push: (b) => applyBatch(cloud, TENANT, b),
});

const one = async (db: Pool, sql: string) => (await db.query(sql)).rows[0];
const push = () => new SyncClient(local, direct(), 'dev1').run();
const load = () => new SnapshotLoader(local, direct()).bootstrap();

d('sync review fixes', () => {
  beforeAll(() => cluster.start());
  afterAll(() => cluster.stop());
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

  it('never sends an older value after a newer one, however the changes overlapped', async () => {
    const cursor = (await one(cloud, `SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x`)).x as string;
    const [a, between, b] = [await cloud.connect(), await cloud.connect(), await cloud.connect()];
    try {
      // Transaction ids are handed out in this order: a, between, b.
      for (const c of [a, between, b]) {
        await c.query('BEGIN');
        await c.query('SELECT pg_current_xact_id()');
      }
      await b.query(`UPDATE "Category" SET "name" = 'First' WHERE "id" = 'c1'`);
      await b.query('COMMIT');
      await a.query(`UPDATE "Category" SET "name" = 'Second' WHERE "id" = 'c1'`);
      await a.query('COMMIT');

      const early = await readFeed(cloud, TENANT, { cursor });
      await between.query('COMMIT');
      const late = await readFeed(cloud, TENANT, { cursor: early.upper });

      const names = [...early.changes, ...late.changes].filter((c) => c.rowId === 'c1').map((c) => c.row?.['name']);
      expect(names.length).toBeGreaterThan(0);
      expect(names.every((n) => n === 'Second')).toBe(true);
    } finally {
      [a, between, b].forEach((c) => c.release());
    }
  });

  it('does not delete website-only rows hidden behind more than 100 known ones', async () => {
    await cloud.query(`INSERT INTO "Client" ("id","name","tenantId") VALUES ('cl1','Big client',$1)`, [TENANT]);
    const addresses = (from: number, to: number) =>
      cloud.query(
        `INSERT INTO "ClientAddress" ("id","clientId","line1","tenantId") SELECT 'ad' || g, 'cl1', 'Street', $1 FROM generate_series($2::int, $3::int) g`,
        [TENANT, from, to],
      );
    await addresses(1, 120);
    await load();
    await addresses(121, 121); // added on the website while the computer was offline
    await local.query(`DELETE FROM "Client" WHERE "id" = 'cl1'`);

    expect((await push()).status).toBe('PARKED');
    expect((await one(cloud, `SELECT count(*)::int n FROM "ClientAddress" WHERE "id" = 'ad121'`)).n).toBe(1);
  });

  describe('payments and receipts made on both sides', () => {
    const invoice = async (paid: number, status: string) => {
      await cloud.query(
        `INSERT INTO "Invoice" ("id","number","createdById","tenantId","total","subtotal","paidAmount","status") VALUES ('i1','INV-1','u1',$1,100,100,$2,$3)`,
        [TENANT, paid, status],
      );
      await cloud.query(
        `INSERT INTO "PaymentSchedule" ("id","invoiceId","installmentNo","dueDate","amount","tenantId") VALUES ('ps1','i1',1,'2030-01-01',50,$1), ('ps2','i1',2,'2030-02-01',50,$1)`,
        [TENANT],
      );
      await load();
    };
    const pay = (db: Pool, amount: number, status: string) => db.query(`UPDATE "Invoice" SET "paidAmount" = "paidAmount" + $1, "status" = $2 WHERE "id" = 'i1'`, [amount, status]);
    const state = async () => ({
      ...(await one(cloud, `SELECT "paidAmount"::float8 AS paid, "status"::text AS status FROM "Invoice" WHERE "id" = 'i1'`)),
      plan: (await cloud.query(`SELECT "status"::text AS s FROM "PaymentSchedule" WHERE "invoiceId" = 'i1' ORDER BY "installmentNo"`)).rows.map((r) => r.s),
    });

    it('marks an invoice paid when the two halves cover it', async () => {
      await invoice(20, 'PARTIALLY_PAID');
      await pay(local, 40, 'PARTIALLY_PAID');
      await pay(cloud, 40, 'PARTIALLY_PAID');

      expect((await push()).status).toBe('OK');
      expect(await state()).toEqual({ paid: 100, status: 'PAID', plan: ['PAID', 'PAID'] });
    });

    it('adds up first payments on an unpaid invoice', async () => {
      await invoice(0, 'UNPAID');
      await pay(local, 30, 'PARTIALLY_PAID');
      await pay(cloud, 30, 'PARTIALLY_PAID');

      expect((await push()).status).toBe('OK');
      expect(await state()).toEqual({ paid: 60, status: 'PARTIALLY_PAID', plan: ['PAID', 'PENDING'] });
    });

    it('still refuses a payment on an invoice cancelled on the website', async () => {
      await invoice(0, 'UNPAID');
      await pay(local, 30, 'PARTIALLY_PAID');
      await cloud.query(`UPDATE "Invoice" SET "status" = 'CANCELLED' WHERE "id" = 'i1'`);

      expect((await push()).status).toBe('PARKED');
    });

    it('completes a purchase order that two part receipts fill', async () => {
      await cloud.query(
        `INSERT INTO "PurchaseOrder" ("id","number","supplierId","warehouseId","createdById","tenantId","total","subtotal","status")
         VALUES ('po9','PO-9','s1','w1','u1',$1,1000,1000,'PARTIALLY_RECEIVED')`,
        [TENANT],
      );
      await cloud.query(
        `INSERT INTO "PurchaseOrderItem" ("id","purchaseOrderId","productId","quantity","unitCost","lineTotal","receivedQty","tenantId") VALUES ('poi9','po9','p1',10,100,1000,2,$1)`,
        [TENANT],
      );
      await load();
      const receive = (db: Pool) => db.query(`UPDATE "PurchaseOrderItem" SET "receivedQty" = "receivedQty" + 4 WHERE "id" = 'poi9'`);
      await receive(local);
      await receive(cloud);

      expect((await push()).status).toBe('OK');
      expect((await one(cloud, `SELECT "status"::text AS s FROM "PurchaseOrder" WHERE "id" = 'po9'`)).s).toBe('RECEIVED');
    });
  });

  it('averages a receipt the computer saw no cost change in', async () => {
    await load();
    await createAndReceivePo(local, 1, 10, 101);
    expect((await push()).status).toBe('OK');
    await cloud.query(`UPDATE "Product" SET "costPrice" = 120 WHERE "id" = 'p1'`);

    // Received at the computer's own average: it logs no product change at all.
    const c = await local.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO "PurchaseOrder" ("id","number","supplierId","warehouseId","createdById","tenantId","total","subtotal","status")
         VALUES ('po2','PO-2','s1','w1','u1',$1,1010,1010,'RECEIVED')`,
        [TENANT],
      );
      await c.query(
        `INSERT INTO "PurchaseOrderItem" ("id","purchaseOrderId","productId","quantity","unitCost","lineTotal","receivedQty","tenantId") VALUES ('poi2','po2','p1',10,101,1010,10,$1)`,
        [TENANT],
      );
      await c.query(`INSERT INTO "GoodsReceipt" ("id","purchaseOrderId","items","createdById","tenantId") VALUES ('gr2','po2','[{"productId":"p1","quantity":10}]'::jsonb,'u1',$1)`, [TENANT]);
      await c.query(`UPDATE "StockLevel" SET "quantity" = "quantity" + 10 WHERE "productId" = 'p1'`);
      await c.query('COMMIT');
    } finally {
      c.release();
    }

    expect((await push()).status).toBe('OK');
    const expected = weightedAverageCost({ onHand: 10, oldCost: 120, receivedQty: 10, receivedUnitCost: 101 });
    expect(Number((await one(cloud, `SELECT "costPrice" AS c FROM "Product" WHERE "id" = 'p1'`)).c)).toBe(expected);
    expect((await one(cloud, `SELECT count(*)::int n FROM "PriceHistory" WHERE "productId" = 'p1' AND "newCostPrice" = ${expected}`)).n).toBe(1);
  });

  it('keep cloud also discards later work that uses a record it removes, but only when agreed', async () => {
    await load();
    await local.query(`INSERT INTO "Client" ("id","name","tenantId") VALUES ('new1','Walk in',$1)`, [TENANT]);
    await local.query(`INSERT INTO "ClientAddress" ("id","clientId","line1","tenantId") VALUES ('addr1','new1','Street',$1)`, [TENANT]);
    await local.query(`UPDATE "Category" SET "name" = 'Unrelated' WHERE "id" = 'c1'`);
    await local.query(`UPDATE "SyncChange" SET "status" = 'PARKED', "error" = 'DB_ERROR: test' WHERE "rowId" = 'new1'`);
    const service = new ConflictService(local, direct());

    const [item] = await service.list();
    expect(item.later).toEqual({ changes: 1, tables: ['ClientAddress'] });
    expect(await service.keepCloud(item.id)).toEqual({ status: 'HAS_LATER', changes: 1 });
    expect((await one(local, `SELECT count(*)::int n FROM "Client" WHERE "id" = 'new1'`)).n).toBe(1);

    expect(await service.keepCloud(item.id, true)).toMatchObject({ status: 'OK', discarded: 2 });
    expect((await one(local, `SELECT (SELECT count(*) FROM "Client" WHERE "id" = 'new1')::int AS c, (SELECT count(*) FROM "ClientAddress" WHERE "id" = 'addr1')::int AS a`))).toEqual({ c: 0, a: 0 });
    // The unrelated edit is still waiting to be sent.
    expect((await one(local, `SELECT count(*)::int n FROM "SyncChange" WHERE "status" = 'PENDING'`)).n).toBe(1);
  });
});
