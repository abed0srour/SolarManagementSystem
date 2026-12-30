import type { Pool } from 'pg';
import { applyBatch, appliedBatchIds } from './apply';
import { schemaFingerprint } from './schema-fingerprint';
import { SyncClient } from './sync-client';
import { PUSHED_TABLES } from './sync-tables';
import { pgAvailable, TENANT, TestCluster } from './test-harness';
import { closureOrder, cols, fks, insertSql, introspect, isKey, lit, q, rowId, sample } from './test-rows';

/**
 * Push test per table family. Rows are generated from the live schema, so every
 * column of every pushed table is exercised: enums, arrays, JSON, decimals,
 * dates, booleans and nullable columns.
 *
 * Per family, on the desktop: insert a fully populated row (A) and a minimal row
 * (B, every nullable column NULL); push; update A to new values and B from NULL
 * to values; push; set A's nullable columns back to NULL; push; delete; push.
 * After each push every pushed table must be identical on both sides.
 */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(240_000);

const FAMILIES: Record<string, string[]> = {
  catalog: ['Category', 'SubCategory', 'Product', 'AttributeDefinition', 'ProductAttribute', 'CompatibilityLink', 'PriceHistory', 'ProductUnit', 'ProductUnitEvent'],
  inventory: ['Warehouse', 'StockLevel', 'StockMovement'],
  purchasing: ['Supplier', 'SupplierProduct', 'PurchaseOrder', 'PurchaseOrderItem', 'GoodsReceipt', 'SupplierReturn'],
  sales: ['Client', 'ClientAddress', 'Quotation', 'QuotationItem', 'SalesOrder', 'SalesOrderItem', 'Refund', 'ReturnItem', 'StoreCreditEntry'],
  finance: ['Invoice', 'InvoiceItem', 'Payment', 'PaymentSchedule', 'Expense', 'CashClose', 'CashMovement'],
  operations: ['Installation', 'EnergyReading', 'ServiceJob', 'WarrantyClaim', 'MaintenanceContract'],
  workers: ['Worker', 'AttendanceEntry'],
  system: ['Attachment', 'AuditLog', 'Setting'],
};

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;
const pushOnce = async (deviceId: string) => {
  const direct = {
    schema: () => schemaFingerprint(cloud),
    applied: (ids: string[]) => appliedBatchIds(cloud, TENANT, ids),
    push: (b: Parameters<typeof applyBatch>[2]) => applyBatch(cloud, TENANT, b),
  };
  return new SyncClient(local, direct, deviceId).run();
};

async function expectIdentical(label: string) {
  for (const t of PUSHED_TABLES) {
    const sql = `SELECT to_jsonb(t)::text AS r FROM ${q(t)} t ORDER BY "id"`;
    const [a, b] = await Promise.all([local.query(sql), cloud.query(sql)]);
    expect({ step: label, table: t, rows: b.rows.map((x) => x.r) }).toEqual({ step: label, table: t, rows: a.rows.map((x) => x.r) });
  }
}

async function step(label: string, statements: string[]) {
  for (const s of statements) {
    try {
      await local.query(s);
    } catch (e) {
      throw new Error(`[${label}] ${s.slice(0, 1500)} -> ${(e as Error).message}`);
    }
  }
  const res = await pushOnce('devF');
  if (res.status !== 'OK' && res.status !== 'NOTHING') {
    const log = await local.query(`SELECT "seq", "txid", "table", "op", "rowId", "status" FROM "SyncChange" WHERE "status" <> 'SENT' ORDER BY "seq" LIMIT 40`);
    throw new Error(`[${label}] push gave ${JSON.stringify(res)}\n${log.rows.map((r) => [r.seq, r.txid, r.table, r.op, r.rowId, r.status].join(' ')).join('\n')}`);
  }
  await expectIdentical(label);
}

d('offline sync, one push test per table family', () => {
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

  it('assigns every pushed table to exactly one family', () => {
    const all = Object.values(FAMILIES).flat().sort();
    expect(all).toEqual([...PUSHED_TABLES].sort());
  });

  it('a parent delete that cascades or nulls its children reaches the cloud without a false conflict (every such foreign key)', async () => {
    const pushed = new Set<string>(PUSHED_TABLES);
    const pairs = fks.filter((f) => pushed.has(f.child) && pushed.has(f.parent) && f.child !== f.parent && (f.onDelete === 'c' || f.onDelete === 'n'));
    expect(pairs.length).toBeGreaterThan(0);
    const failures: string[] = [];
    const skipped: string[] = [];
    for (const fk of pairs) {
      if (process.env.SYNC_FK_ONLY && !`${fk.child}.${fk.col}`.includes(process.env.SYNC_FK_ONLY)) continue;
      // Fresh databases per foreign key, so one failure cannot hide the next.
      const p = await cluster.pair();
      p.cloud.on('error', () => undefined);
      p.local.on('error', () => undefined);
      await cloud.end();
      await local.end();
      cloud = p.cloud;
      local = p.local;
      try {
        const order = closureOrder([fk.child]);
        const generated = new Set(order);
        await step('seed', order.map((t) => insertSql(t, 'A', generated)));
        await step('delete parent', [`DELETE FROM ${q(fk.parent)} WHERE "id" = ${lit(rowId(fk.parent, 'A'))}`]);
        const left = await local.query(`SELECT count(*) n FROM ${q(fk.child)} WHERE "id" = ${lit(rowId(fk.child, 'A'))}`);
        // sanity: the cascade really did something on the desktop (child gone, or its column nulled)
        expect(fk.onDelete === 'c' ? Number(left.rows[0].n) === 0 : Number(left.rows[0].n) === 1).toBe(true);
      } catch (e) {
        if (process.env.SYNC_FK_ONLY) console.log(JSON.stringify((await cloud.query('SELECT * FROM "SyncConflict"')).rows, null, 1).slice(0, 3000));
        // A parent that other, restrictive foreign keys still point at cannot be deleted locally either: not a sync case.
        if (/violates foreign key constraint/.test((e as Error).message) && (e as Error).message.startsWith('[delete parent]')) {
          skipped.push(`${fk.child}.${fk.col}`);
          continue;
        }
        failures.push(`${fk.child}.${fk.col} -> ${fk.parent} (${fk.onDelete}): ${(e as Error).message.split('\n')[0]}`);
      }
    }
    expect(failures).toEqual([]);
    // Report, not assert, how many scenarios the local database itself refused to build.
    console.log(`cascade scenarios run: ${pairs.length - skipped.length}, not constructible (local RESTRICT): ${skipped.length}`);
    expect(pairs.length - skipped.length).toBeGreaterThan(3);
  });

  it('JSON columns arrive exactly: scalars, arrays, null, nested decimals and numbers beyond 53 bits', async () => {
    const values: Array<[string, string]> = [
      ['num', '5'],
      ['dec', '12.50'],
      ['str', '"hello"'],
      ['bool', 'true'],
      ['arr', '[1, 2.50, "x", null, {"k": 3.10}]'],
      ['obj', '{"price": 12.50, "qty": 3, "nested": {"big": 12345678901234567890, "tiny": 0.000000000000000000123}}'],
    ];
    // (A JSON null in a NOT NULL column is the one value a row-as-JSON cannot carry: it reads back as SQL NULL. The app never stores one.)
    const sql = values.map(([k, v]) => `INSERT INTO "Setting" ("id","key","value","tenantId") VALUES ('set_${k}', 'k.${k}', '${v.replace(/'/g, "''")}'::jsonb, '${TENANT}')`);
    await step('insert json settings', sql);
    await step('update json settings', values.map(([k]) => `UPDATE "Setting" SET "value" = '{"changed": 1.0}'::jsonb WHERE "id" = 'set_${k}'`));
  });

  it('device-local settings (desktop.*, backup.*) are never logged or pushed', async () => {
    await local.query(`INSERT INTO "Setting" ("id","key","value","tenantId") VALUES ('s_dev','desktop.window','{"w":1}','${TENANT}'), ('s_bak','backup.schedule','{"on":true}','${TENANT}'), ('s_co','company','{"name":"X"}','${TENANT}')`);
    await local.query(`UPDATE "Setting" SET "value" = '{"w":2}' WHERE "id" = 's_dev'`);
    await local.query(`DELETE FROM "Setting" WHERE "id" = 's_bak'`);
    const logged = (await local.query(`SELECT "rowId" FROM "SyncChange" ORDER BY "seq"`)).rows.map((r) => r.rowId);
    expect(logged).toEqual(['s_co']);
    expect((await pushOnce('devF')).status).toBe('OK');
    expect((await cloud.query(`SELECT "key" FROM "Setting" ORDER BY "key"`)).rows.map((r) => r.key)).toEqual(['company']);

    // Defence in depth: a hand-made batch carrying one is refused by the cloud too.
    const row = { id: 's_forged', key: 'desktop.forged', value: {}, tenantId: TENANT };
    const forged = await applyBatch(cloud, TENANT, {
      id: 'forged:1',
      deviceId: 'forged',
      schemaFingerprint: await schemaFingerprint(cloud),
      changes: [{ seq: 1, table: 'Setting', op: 'INSERT', rowId: 's_forged', tenantId: TENANT, oldRow: null, newRow: row }],
    });
    expect(forged.status).not.toBe('APPLIED');
    expect(Number((await cloud.query(`SELECT count(*) n FROM "Setting" WHERE "key" = 'desktop.forged'`)).rows[0].n)).toBe(0);
  });

  for (const [family, members] of Object.entries(FAMILIES)) {
    it(`${family}: inserts, updates, NULL transitions and deletes reach the cloud identically`, async () => {
      const order = closureOrder(members);
      const generated = new Set(order);

      await step('insert A and B', order.flatMap((t) => [insertSql(t, 'A', generated), insertSql(t, 'B', generated)]));

      // Update only the family's own tables; ancestors stay as inserted.
      const updatable = order.filter((t) => members.includes(t));
      const updates: string[] = [];
      for (const t of updatable) {
        const free = cols.get(t)!.filter((c) => !isKey(t, c));
        if (free.length === 0) continue;
        updates.push(`UPDATE ${q(t)} SET ${free.map((c) => `${q(c.name)} = ${sample(t, c, 'A', 2)}`).join(', ')} WHERE "id" = ${lit(rowId(t, 'A'))}`);
        const fill = free.filter((c) => c.nullable);
        if (fill.length) updates.push(`UPDATE ${q(t)} SET ${fill.map((c) => `${q(c.name)} = ${sample(t, c, 'B', 1)}`).join(', ')} WHERE "id" = ${lit(rowId(t, 'B'))}`);
      }
      await step('update A, fill B', updates);

      const nulls: string[] = [];
      for (const t of updatable) {
        const nullable = cols.get(t)!.filter((c) => !isKey(t, c) && c.nullable);
        if (nullable.length) nulls.push(`UPDATE ${q(t)} SET ${nullable.map((c) => `${q(c.name)} = NULL`).join(', ')} WHERE "id" = ${lit(rowId(t, 'A'))}`);
      }
      await step('A back to NULL', nulls);

      const deletes = [...order].reverse().flatMap((t) => [`DELETE FROM ${q(t)} WHERE "id" IN (${lit(rowId(t, 'A'))}, ${lit(rowId(t, 'B'))})`]);
      await step('delete', deletes);
      // Nothing left behind in the log either.
      expect(Number((await local.query(`SELECT count(*) n FROM "SyncChange" WHERE "status" <> 'SENT'`)).rows[0].n)).toBe(0);
    });
  }
});
