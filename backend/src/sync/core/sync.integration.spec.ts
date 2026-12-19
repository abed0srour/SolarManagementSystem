import type { Pool } from 'pg';
import { applyBatch, appliedBatchIds, ApplyHooks } from './apply';
import { schemaFingerprint } from './schema-fingerprint';
import { SyncClient } from './sync-client';
import { PushResult, SYNC_ALLOWED_TABLES, SyncBatch, SyncTransport } from './types';
import { createAndReceivePo, OTHER_TENANT, pgAvailable, TENANT, TestCluster } from './test-harness';

/**
 * Phase 0 sync, against real Postgres 17 instances started just for this file.
 * Skipped when no Postgres binaries are found (set SYNC_TEST_PG_BIN to point at them).
 */
const d = pgAvailable ? describe : describe.skip;

jest.setTimeout(120_000);

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;
const DEVICE = 'dev1';

/** Talks straight to the cloud pool; `hooks` and `wrap` inject faults. */
function direct(opts: { hooks?: () => ApplyHooks; wrap?: (push: (b: SyncBatch) => Promise<PushResult>) => (b: SyncBatch) => Promise<PushResult> } = {}): SyncTransport {
  const push = (b: SyncBatch) => applyBatch(cloud, TENANT, b, opts.hooks?.());
  return {
    schema: () => schemaFingerprint(cloud),
    applied: (ids) => appliedBatchIds(cloud, TENANT, ids),
    push: opts.wrap ? opts.wrap(push) : push,
  };
}

const count = async (db: Pool, sql: string) => Number((await db.query(sql)).rows[0].n);

/** Every synced table, row for row, must be byte-identical on both sides. */
async function expectIdentical() {
  for (const t of SYNC_ALLOWED_TABLES) {
    const q = `SELECT to_jsonb(t) AS r FROM "${t}" t ORDER BY "id"`;
    const [a, b] = await Promise.all([local.query(q), cloud.query(q)]);
    expect({ table: t, rows: b.rows.map((x) => x.r) }).toEqual({ table: t, rows: a.rows.map((x) => x.r) });
  }
}

d('offline sync, phase 0', () => {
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
    // A killed backend reports on idle pooled clients; that must not crash the test run.
    cloud.on('error', () => undefined);
    local.on('error', () => undefined);
  });

  afterEach(async () => {
    await Promise.allSettled([cloud.end(), local.end()]);
  });

  it('captures a whole PO receipt as one ordered batch and the cloud ends up identical', async () => {
    await createAndReceivePo(local, 1);
    // PO, item, receipt, stock, product cost: 5 changes, one transaction.
    expect(await count(local, `SELECT count(*) n FROM "SyncChange"`)).toBe(5);
    expect(await count(local, `SELECT count(DISTINCT txid) n FROM "SyncChange"`)).toBe(1);

    const client = new SyncClient(local, direct(), DEVICE);
    expect(await client.run()).toEqual({ status: 'OK', sent: 5, batches: 1 });
    expect(await client.pending()).toBe(0);
    await expectIdentical();
    expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(1);
    expect(await client.run()).toEqual({ status: 'NOTHING' });
  });

  describe('duplicate batches', () => {
    it('re-sending an applied batch is a no-op with zero duplicate rows', async () => {
      await createAndReceivePo(local, 1);
      const client = new SyncClient(local, direct(), DEVICE);
      await client.run();

      const before = await count(cloud, `SELECT (SELECT count(*) FROM "PurchaseOrder") + (SELECT count(*) FROM "StockLevel") + (SELECT count(*) FROM "GoodsReceipt") n`);
      const rows = (await local.query(`SELECT "seq"::int seq,"table","op","rowId","tenantId","oldRow","newRow" FROM "SyncChange" ORDER BY seq`)).rows;
      const batch: SyncBatch = { id: `${DEVICE}:${rows[0].seq}`, deviceId: DEVICE, schemaFingerprint: await schemaFingerprint(local), changes: rows };

      expect(await applyBatch(cloud, TENANT, batch)).toEqual({ status: 'DUPLICATE' });
      expect(await applyBatch(cloud, TENANT, batch)).toEqual({ status: 'DUPLICATE' });

      expect(await count(cloud, `SELECT (SELECT count(*) FROM "PurchaseOrder") + (SELECT count(*) FROM "StockLevel") + (SELECT count(*) FROM "GoodsReceipt") n`)).toBe(before);
      expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(1);
      await expectIdentical();
    });

    it('two simultaneous sends of the same batch apply it exactly once', async () => {
      await createAndReceivePo(local, 1);
      const rows = (await local.query(`SELECT "seq"::int seq,"table","op","rowId","tenantId","oldRow","newRow" FROM "SyncChange" ORDER BY seq`)).rows;
      const batch: SyncBatch = { id: `${DEVICE}:${rows[0].seq}`, deviceId: DEVICE, schemaFingerprint: await schemaFingerprint(local), changes: rows };

      const results = await Promise.all([applyBatch(cloud, TENANT, batch), applyBatch(cloud, TENANT, batch)]);
      expect(results.map((r) => r.status).sort()).toEqual(['APPLIED', 'DUPLICATE']);
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(1);
      await expectIdentical();
    });

    it('a local log reset to PENDING after a full sync is recognised and not re-sent', async () => {
      await createAndReceivePo(local, 1);
      const client = new SyncClient(local, direct(), DEVICE);
      await client.run();
      await local.query(`UPDATE "SyncChange" SET "status" = 'PENDING'`); // as if the acknowledgement was never stored

      expect(await client.run()).toEqual({ status: 'OK', sent: 5, batches: 1 });
      expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(1);
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(1);
      await expectIdentical();
    });
  });

  describe('network cut', () => {
    it('before the cloud receives anything: nothing is lost, the next run completes', async () => {
      await createAndReceivePo(local, 1);
      await createAndReceivePo(local, 2);
      const down = new SyncClient(local, direct({ wrap: () => async () => { throw new Error('ECONNRESET'); } }), DEVICE);

      const r = await down.run();
      expect(r.status).toBe('OFFLINE');
      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE status = 'PENDING'`)).toBe(10);
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(0);

      expect(await new SyncClient(local, direct(), DEVICE).run()).toEqual({ status: 'OK', sent: 10, batches: 2 });
      await expectIdentical();
    });

    it('mid-batch inside the cloud transaction: the batch is rolled back whole, then resent', async () => {
      await createAndReceivePo(local, 1);
      const cut = new SyncClient(local, direct({ hooks: () => ({ beforeCommit: async () => { throw new Error('connection terminated'); } }) }), DEVICE);

      expect((await cut.run()).status).toBe('OFFLINE');
      // Atomic: not a single row of the half-applied batch, and no "applied" record claiming otherwise.
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(0);
      expect(await count(cloud, `SELECT count(*) n FROM "StockLevel"`)).toBe(0);
      expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(0);
      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE status = 'PENDING'`)).toBe(5);

      expect(await new SyncClient(local, direct(), DEVICE).run()).toEqual({ status: 'OK', sent: 5, batches: 1 });
      await expectIdentical();
    });

    it('after the cloud committed but before the acknowledgement arrived: no duplicates on retry', async () => {
      await createAndReceivePo(local, 1);
      const lostAck = new SyncClient(
        local,
        direct({ wrap: (push) => async (b) => { await push(b); throw new Error('ack lost'); } }),
        DEVICE,
      );

      expect((await lostAck.run()).status).toBe('OFFLINE');
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(1); // it did land
      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE status = 'PENDING'`)).toBe(5); // desktop does not know

      expect(await new SyncClient(local, direct(), DEVICE).run()).toEqual({ status: 'OK', sent: 5, batches: 1 });
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(1);
      expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(1);
      await expectIdentical();
    });

    it('cut after the first of three batches: only the remaining two are sent next time', async () => {
      for (const n of [1, 2, 3]) await createAndReceivePo(local, n);
      let calls = 0;
      const flaky = new SyncClient(
        local,
        direct({ wrap: (push) => async (b) => { if (++calls === 2) throw new Error('ECONNRESET'); return push(b); } }),
        DEVICE,
      );

      expect((await flaky.run()).status).toBe('OFFLINE');
      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE status = 'SENT'`)).toBe(5);
      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE status = 'PENDING'`)).toBe(10);

      expect(await new SyncClient(local, direct(), DEVICE).run()).toEqual({ status: 'OK', sent: 10, batches: 2 });
      expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(3);
      await expectIdentical();
    });
  });

  describe('power cut', () => {
    it('a crash mid-transaction leaves data and sync log consistent, and sync still works after restart', async () => {
      await createAndReceivePo(local, 1); // committed before the crash

      // An uncommitted receipt: the capture trigger has already written its log rows inside this transaction.
      const open = await local.connect();
      // The crash kills this very connection; that is the point, not a test error.
      open.on('error', () => undefined);
      await open.query('BEGIN');
      await open.query(
        `INSERT INTO "PurchaseOrder" ("id","number","supplierId","warehouseId","createdById","tenantId","total","subtotal")
         VALUES ('po-crash','PO-CRASH','s1','w1','u1','${TENANT}',500,500)`,
      );
      await open.query(
        `INSERT INTO "PurchaseOrderItem" ("id","purchaseOrderId","productId","quantity","unitCost","lineTotal","tenantId")
         VALUES ('poi-crash','po-crash','p1',5,100,500,'${TENANT}')`,
      );
      expect(await count(local, `SELECT count(*) n FROM "SyncChange"`)).toBe(5); // other sessions cannot see the open tx's log rows

      await cluster.crash(); // no COMMIT, no shutdown, no checkpoint
      try {
        open.release(true);
        await local.end().catch(() => undefined);
        await cloud.end().catch(() => undefined);
      } finally {
        await cluster.boot(); // crash recovery runs here; always bring the server back for later tests
      }

      const url = cluster.url(`local_${(cluster as any).dbCount}`);
      const { Pool } = await import('pg');
      local = new Pool(url);
      local.on('error', () => undefined);
      cloud = new Pool(cluster.url(`cloud_${(cluster as any).dbCount}`));
      cloud.on('error', () => undefined);

      // The unfinished receipt vanished together with its log rows; the committed one is whole.
      expect(await count(local, `SELECT count(*) n FROM "PurchaseOrder" WHERE id = 'po-crash'`)).toBe(0);
      expect(await count(local, `SELECT count(*) n FROM "PurchaseOrderItem" WHERE id = 'poi-crash'`)).toBe(0);
      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE "rowId" IN ('po-crash','poi-crash')`)).toBe(0);
      expect(await count(local, `SELECT count(*) n FROM "SyncChange"`)).toBe(5);
      // Every logged INSERT still has its row, and vice versa.
      for (const [table, id] of [['PurchaseOrder', 'po1'], ['PurchaseOrderItem', 'poi1'], ['GoodsReceipt', 'gr1'], ['StockLevel', 'sl1']] as const) {
        expect(await count(local, `SELECT count(*) n FROM "${table}" WHERE id = '${id}'`)).toBe(1);
        expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE "table" = '${table}' AND "rowId" = '${id}' AND op = 'INSERT'`)).toBe(1);
      }
      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE status <> 'PENDING'`)).toBe(0);

      expect(await new SyncClient(local, direct(), DEVICE).run()).toEqual({ status: 'OK', sent: 5, batches: 1 });
      await expectIdentical();
    });
  });

  describe('conflicts', () => {
    it('a stale edit is flagged as a SyncConflict and the cloud row is not overwritten', async () => {
      await createAndReceivePo(local, 1);
      const client = new SyncClient(local, direct(), DEVICE);
      await client.run();

      // Offline, the desktop edits the order...
      await local.query(`UPDATE "PurchaseOrder" SET "notes" = 'edited offline' WHERE id = 'po1'`);
      // ...while someone changes the same order in the cloud.
      await cloud.query(`UPDATE "PurchaseOrder" SET "notes" = 'edited online' WHERE id = 'po1'`);

      const r = await client.run();
      expect(r.status).toBe('PARKED');
      const row = (await cloud.query(`SELECT "notes" FROM "PurchaseOrder" WHERE id = 'po1'`)).rows[0];
      expect(row.notes).toBe('edited online'); // not overwritten

      const conflicts = (await cloud.query(`SELECT "table","rowId","reason","oldRow","newRow","cloudRow","status" FROM "SyncConflict"`)).rows;
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]).toMatchObject({ table: 'PurchaseOrder', rowId: 'po1', reason: 'CLOUD_CHANGED', status: 'OPEN' });
      expect(conflicts[0].cloudRow.notes).toBe('edited online');
      expect(conflicts[0].newRow.notes).toBe('edited offline');

      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE status = 'PARKED'`)).toBe(1);
    });

    it('everything after a parked change waits (nothing lands without what it depends on)', async () => {
      await createAndReceivePo(local, 1);
      const client = new SyncClient(local, direct(), DEVICE);
      await client.run();
      await local.query(`UPDATE "PurchaseOrder" SET "notes" = 'offline' WHERE id = 'po1'`);
      await cloud.query(`UPDATE "PurchaseOrder" SET "notes" = 'online' WHERE id = 'po1'`);
      await createAndReceivePo(local, 2); // a later, independent-looking change

      expect((await client.run()).status).toBe('PARKED');
      expect((await client.run()).status).toBe('BLOCKED');
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder" WHERE id = 'po2'`)).toBe(0);
    });

    it('a row deleted in the cloud is a conflict, not a silent re-create', async () => {
      await createAndReceivePo(local, 1);
      const client = new SyncClient(local, direct(), DEVICE);
      await client.run();
      await cloud.query(`DELETE FROM "GoodsReceipt" WHERE id = 'gr1'`);
      await local.query(`UPDATE "GoodsReceipt" SET "notes" = 'x' WHERE id = 'gr1'`);

      expect((await client.run()).status).toBe('PARKED');
      expect((await cloud.query(`SELECT "reason" FROM "SyncConflict"`)).rows[0].reason).toBe('ROW_MISSING');
      expect(await count(cloud, `SELECT count(*) n FROM "GoodsReceipt" WHERE id = 'gr1'`)).toBe(0);
    });

    it('a database rule violation (duplicate PO number) parks the change instead of failing silently', async () => {
      await cloud.query(
        `INSERT INTO "PurchaseOrder" ("id","number","supplierId","warehouseId","createdById","tenantId") VALUES ('other','PO-1','s1','w1','u1','${TENANT}')`,
      );
      await createAndReceivePo(local, 1);

      const r = await new SyncClient(local, direct(), DEVICE).run();
      expect(r.status).toBe('PARKED');
      expect(await count(cloud, `SELECT count(*) n FROM "SyncConflict" WHERE reason = 'DB_ERROR'`)).toBe(1);
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrderItem"`)).toBe(0); // whole batch rolled back
    });
  });

  describe('schema version', () => {
    it('refuses to push when the schemas differ, and sends nothing', async () => {
      await createAndReceivePo(local, 1);
      await cloud.query(`ALTER TABLE "PurchaseOrder" ADD COLUMN "newer" text`);

      const r = await new SyncClient(local, direct(), DEVICE).run();
      expect(r.status).toBe('SCHEMA_MISMATCH');
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(0);
      expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE status = 'PENDING'`)).toBe(5);
    });

    it('the cloud enforces it too, not just the client', async () => {
      await createAndReceivePo(local, 1);
      const rows = (await local.query(`SELECT "seq"::int seq,"table","op","rowId","tenantId","oldRow","newRow" FROM "SyncChange" ORDER BY seq`)).rows;
      const res = await applyBatch(cloud, TENANT, { id: 'x:1', deviceId: 'x', schemaFingerprint: 'stale-client-build', changes: rows });
      expect(res.status).toBe('SCHEMA_MISMATCH');
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(0);
    });

    it('identical schemas give identical fingerprints, sync tables excluded', async () => {
      expect(await schemaFingerprint(local)).toBe(await schemaFingerprint(cloud));
    });
  });

  describe('what the cloud will accept', () => {
    const base = async (): Promise<SyncBatch> => {
      await createAndReceivePo(local, 1);
      const rows = (await local.query(`SELECT "seq"::int seq,"table","op","rowId","tenantId","oldRow","newRow" FROM "SyncChange" ORDER BY seq`)).rows;
      return { id: 'x:1', deviceId: 'x', schemaFingerprint: await schemaFingerprint(local), changes: rows };
    };

    it("rejects another store's rows", async () => {
      const b = await base();
      b.changes[0].newRow = { ...(b.changes[0].newRow as object), tenantId: OTHER_TENANT };
      expect((await applyBatch(cloud, TENANT, b)).status).toBe('CONFLICT');
      expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(0);
    });

    it('rejects tables outside the allow-list (no way to reach auth, profiles or tokens)', async () => {
      const b = await base();
      b.changes[0] = { ...b.changes[0], table: 'profiles' };
      const res = await applyBatch(cloud, TENANT, b);
      expect(res.status).toBe('CONFLICT');
      expect(res).toMatchObject({ reason: expect.stringContaining('TABLE_NOT_ALLOWED') });
    });
  });
});
