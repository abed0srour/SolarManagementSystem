import type { Pool, PoolClient } from 'pg';
import { round2 } from '../../common/calc';
import { weightedAverageCost } from '../../common/costing';
import { columnsMarkedByCloud, isOnlyAutoMark } from './auto-marks';
import { COUNTER_COLUMNS, installNorm } from './normalize';
import { schemaFingerprint } from './schema-fingerprint';
import { DEVICE_LOCAL_SETTING_KEY } from './sync-tables';
import { PushResult, SYNC_ALLOWED_TABLES, SyncBatch, SyncChangeRow } from './types';

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
const num = (v: unknown) => Number(v ?? 0);

/** A change that must not be applied; carries what to record about it. */
class Refusal extends Error {
  constructor(
    readonly change: SyncChangeRow,
    readonly reason: string,
    readonly detail?: string,
    readonly cloudRow?: unknown,
  ) {
    super(`${reason}${detail ? `: ${detail}` : ''}`);
  }
}

export interface ApplyHooks {
  /** Test seam: runs after every change is applied and before COMMIT (simulates a crash). */
  beforeCommit?: () => Promise<void>;
}

/** The cloud's own weighted-average cost for a product that the batch received stock of. */
interface CostPlan {
  /** What the desktop computed, if it changed its cost. Used to find its PriceHistory row, never written. */
  localNewCost: string | null;
  /** Who received the goods, for a cost the desktop saw no reason to change. */
  receivedBy?: string;
  cloudOldCost: number;
  cloudNewCost: number;
}

interface Ctx {
  columns: Map<string, Set<string>>;
  costPlans: Map<string, CostPlan>;
  /** Changes the desktop made through a foreign-key action; the cloud repeats them itself. Checked at the end. */
  cascaded: SyncChangeRow[];
  /** Single-column foreign keys by child table, with their ON DELETE rule ('c' cascade, 'n' set null). */
  fks: Map<string, Array<{ col: string; parent: string; rule: string }>>;
  /** `${table}#${id}` of every row this batch deletes. */
  deletes: Set<string>;
  /** Invoices whose paid amount this batch moves: their status is worked out again from the combined total. */
  paidInvoices: Set<string>;
  /** Purchase orders this batch receives goods on: likewise. */
  receivedOrders: Set<string>;
}

/** Invoice statuses that only say how much has been paid. CANCELLED is a decision, and is always compared. */
const PAYMENT_STATUSES = ['UNPAID', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'];

const changed = (c: SyncChangeRow) =>
  Object.keys(c.newRow ?? {}).filter((col) => JSON.stringify(c.oldRow?.[col]) !== JSON.stringify(c.newRow?.[col]));

/**
 * True when the change is what a foreign-key action produces from a parent delete in this
 * same batch: a child delete under ON DELETE CASCADE, or a child update that only nulls
 * columns under ON DELETE SET NULL.
 */
function isCascadeInduced(change: SyncChangeRow, ctx: Ctx): boolean {
  const old = change.oldRow;
  const fks = ctx.fks.get(change.table);
  if (!old || !fks || ctx.deletes.size === 0) return false;
  const parentDeleted = (fk: { col: string; parent: string }) => old[fk.col] != null && String(old[fk.col]) !== change.rowId && ctx.deletes.has(`${fk.parent}#${String(old[fk.col])}`);
  if (change.op === 'DELETE') return fks.some((fk) => fk.rule === 'c' && parentDeleted(fk));
  const after = change.newRow ?? {};
  const changed = Object.keys(after).filter((c) => JSON.stringify(old[c]) !== JSON.stringify(after[c]));
  return (
    changed.length > 0 &&
    changed.every((c) => {
      const fk = fks.find((f) => f.col === c && f.rule === 'n');
      return !!fk && after[c] == null && parentDeleted(fk);
    })
  );
}

async function loadForeignKeys(client: PoolClient): Promise<Ctx['fks']> {
  const r = await client.query(
    `SELECT replace(c.conrelid::regclass::text, '"', '') AS child, a.attname AS col,
            replace(c.confrelid::regclass::text, '"', '') AS parent, c.confdeltype::text AS rule
       FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1 AND c.confdeltype IN ('c', 'n')`,
  );
  const map: Ctx['fks'] = new Map();
  for (const row of r.rows) map.set(row.child, [...(map.get(row.child) ?? []), { col: row.col, parent: row.parent, rule: row.rule }]);
  return map;
}

/**
 * Apply one batch to the cloud database, all-or-nothing.
 *
 * Exactly-once comes from three things working together:
 *  1. the batch id is inserted into SyncAppliedBatch FIRST, in the same
 *     transaction as the data, so "applied" and "data present" cannot disagree;
 *  2. a second send of the same id finds the row and does nothing;
 *  3. a concurrent send of the same id blocks on that insert until the first
 *     commits, then sees it.
 *
 * Nothing is overwritten blindly. An UPDATE or DELETE is applied only when the
 * cloud row still equals the row the desktop saw. Two kinds of column are the
 * exception, because "equal" is the wrong question for them:
 *  - running totals (stock, balances, received quantities) are applied as the
 *    difference the desktop made, so cloud-side activity in between is kept;
 *  - a product's weighted-average cost is recomputed from the cloud's own stock,
 *    never copied from the desktop.
 * Marks that scheduled jobs make from a date alone are forgiven too (auto-marks.ts).
 */
export async function applyBatch(
  pool: Pool,
  tenantId: string,
  batch: SyncBatch,
  hooks: ApplyHooks = {},
): Promise<PushResult> {
  const client = await pool.connect();
  try {
    const cloudFp = await schemaFingerprint(client);
    if (cloudFp !== batch.schemaFingerprint) {
      return { status: 'SCHEMA_MISMATCH', cloud: cloudFp, client: batch.schemaFingerprint };
    }
    await installNorm(client);

    await client.query('BEGIN');
    try {
      // `true` = transaction-local, so it cannot leak to the next user of the pooled connection.
      await client.query(`SELECT set_config('sync.applying', 'on', true)`);
      // The cloud's change feed records who caused a change, so a pull can tell a device's own echo from a website edit.
      await client.query(`SELECT set_config('sync.origin', $1, true)`, [batch.deviceId]);

      const claim = await client.query(
        `INSERT INTO "SyncAppliedBatch" ("id", "deviceId", "tenantId", "changeCount", "schemaFingerprint")
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("id") DO NOTHING RETURNING "id"`,
        [batch.id, batch.deviceId, tenantId, batch.changes.length, batch.schemaFingerprint],
      );
      if (claim.rowCount === 0) {
        await client.query('ROLLBACK');
        return { status: 'DUPLICATE' };
      }

      const deletes = new Set(batch.changes.filter((c) => c.op === 'DELETE').map((c) => `${c.table}#${c.rowId}`));
      const ctx: Ctx = {
        columns: new Map(),
        costPlans: await planCosts(client, batch),
        cascaded: [],
        deletes,
        paidInvoices: new Set(
          batch.changes.filter((c) => c.table === 'Invoice' && c.op === 'UPDATE' && changed(c).includes('paidAmount')).map((c) => c.rowId),
        ),
        receivedOrders: new Set(
          batch.changes
            .filter((c) => c.table === 'PurchaseOrderItem' && c.op === 'UPDATE' && changed(c).includes('receivedQty'))
            .map((c) => String(c.newRow?.['purchaseOrderId'])),
        ),
        fks: deletes.size > 0 ? await loadForeignKeys(client) : new Map(),
      };
      await guardParentDeletes(client, batch, ctx);
      for (const change of batch.changes) {
        await applyChange(client, tenantId, change, ctx);
      }

      await verifyCascades(client, batch, ctx);
      await settleStatuses(client, ctx);
      await settleCosts(client, tenantId, batch, ctx);
      if (hooks.beforeCommit) await hooks.beforeCommit();
      await client.query('COMMIT');
      return { status: 'APPLIED' };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (err instanceof Refusal) {
        await recordConflict(pool, tenantId, batch.id, err);
        return err.reason === 'DB_ERROR'
          ? { status: 'FAILED', changeSeq: err.change.seq, error: err.message }
          : { status: 'CONFLICT', changeSeq: err.change.seq, reason: err.message };
      }
      throw err; // connection loss etc.: the caller treats it as "no answer", not "refused"
    }
  } finally {
    client.release();
  }
}

/**
 * For every product the desktop received stock of, work out what the cost should be against the CLOUD's
 * stock and cost, using the same formula the website uses.
 *
 * The desktop's answer cannot be copied: it was averaged against the desktop's stock, which may differ
 * from the cloud's after a sale or receipt made there. What transfers is what came in and at what price.
 * A goods receipt says so line by line. A stock adjustment with a price does not, so there the inbound
 * unit cost is backed out of the desktop's own before/after figures.
 */
async function planCosts(client: PoolClient, batch: SyncBatch): Promise<Map<string, CostPlan>> {
  const plans = new Map<string, CostPlan>();
  const localCost = new Map<string, string>();
  for (const c of batch.changes) {
    if (c.table === 'Product' && c.op === 'UPDATE' && changed(c).includes('costPrice')) localCost.set(c.rowId, String(c.newRow?.['costPrice']));
  }

  const state = new Map<string, { old: number; cost: number; onHand: number } | null>();
  const load = async (productId: string) => {
    let s = state.get(productId);
    if (s === undefined) {
      const row = await client.query(
        `SELECT p."costPrice"::text AS cost,
                (SELECT COALESCE(sum(s."quantity"), 0) FROM "StockLevel" s WHERE s."productId" = p."id")::text AS on_hand
           FROM "Product" p WHERE p."id" = $1`,
        [productId],
      );
      // A product that is gone: its changes will be refused as ROW_MISSING.
      s = row.rows[0] ? { old: num(row.rows[0].cost), cost: num(row.rows[0].cost), onHand: num(row.rows[0].on_hand) } : null;
      state.set(productId, s);
    }
    return s;
  };

  for (const receipt of batch.changes) {
    if (receipt.table !== 'GoodsReceipt' || receipt.op !== 'INSERT' || !receipt.newRow) continue;
    const raw = receipt.newRow['items'];
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    // The column takes any JSON: anything but a list of lines says nothing about cost.
    if (!Array.isArray(parsed) || parsed.length === 0) continue;
    const lines = parsed as Array<{ productId: string; quantity: number }>;
    const order = await orderAsReceived(client, batch, String(receipt.newRow['purchaseOrderId']));
    for (const line of lines) {
      const s = await load(line.productId);
      if (!s) continue;
      const unitCost = order.unitCost.get(line.productId);
      if (unitCost !== undefined) {
        s.cost = weightedAverageCost({
          onHand: s.onHand,
          oldCost: s.cost,
          receivedQty: num(line.quantity),
          receivedUnitCost: round2(unitCost + order.deliveryPerUnit),
        });
        plans.set(line.productId, {
          localNewCost: localCost.get(line.productId) ?? null,
          receivedBy: String(receipt.newRow['createdById']),
          cloudOldCost: s.old,
          cloudNewCost: s.cost,
        });
      }
      s.onHand += num(line.quantity);
    }
  }

  for (const c of batch.changes) {
    if (plans.has(c.rowId) || c.table !== 'Product' || c.op !== 'UPDATE' || !c.oldRow || !c.newRow || !c.meta?.onHandBefore) continue;
    const c0 = num(c.oldRow['costPrice']);
    const c1 = num(c.newRow['costPrice']);
    if (c0 === c1) continue;

    // Stock the desktop took in for this product within this same transaction.
    let received = 0;
    for (const s of batch.changes) {
      if (s.table !== 'StockLevel' || s.newRow?.['productId'] !== c.rowId) continue;
      received += num(s.newRow?.['quantity']) - num(s.oldRow?.['quantity']);
    }
    if (received <= 0) continue; // not a receipt: a plain cost edit, handled as an ordinary column

    const localOnHand = Math.max(num(c.meta.onHandBefore), 0);
    const unitCost = (c1 * (localOnHand + received) - localOnHand * c0) / received;

    const s = await load(c.rowId);
    if (!s) continue;
    plans.set(c.rowId, {
      localNewCost: String(c.newRow['costPrice']),
      cloudOldCost: s.old,
      cloudNewCost: weightedAverageCost({ onHand: s.onHand, oldCost: s.cost, receivedQty: received, receivedUnitCost: unitCost }),
    });
  }
  return plans;
}

/** A purchase order's unit costs and delivery cost per unit, as the desktop saw them when it received. */
async function orderAsReceived(client: PoolClient, batch: SyncBatch, orderId: string) {
  const inBatch = (table: string) => batch.changes.filter((c) => c.table === table && c.newRow);
  const found = await client.query(
    `SELECT "id", "productId", "quantity", "unitCost"::text AS "unitCost" FROM "PurchaseOrderItem" WHERE "purchaseOrderId" = $1`,
    [orderId],
  );
  const items = new Map<string, Record<string, unknown>>(found.rows.map((r) => [r.id as string, r]));
  for (const c of inBatch('PurchaseOrderItem')) if (c.newRow!['purchaseOrderId'] === orderId) items.set(c.rowId, c.newRow!);
  const header =
    inBatch('PurchaseOrder').find((c) => c.rowId === orderId)?.newRow ??
    (await client.query(`SELECT "hasDeliveryCost", "deliveryCost"::text AS "deliveryCost" FROM "PurchaseOrder" WHERE "id" = $1`, [orderId])).rows[0];
  const all = [...items.values()];
  const totalQty = all.reduce((s, i) => s + num(i['quantity']), 0);
  return {
    unitCost: new Map(all.map((i) => [String(i['productId']), num(i['unitCost'])])),
    deliveryPerUnit: header?.['hasDeliveryCost'] && totalQty > 0 ? num(header['deliveryCost']) / totalQty : 0,
  };
}

/**
 * A receipt at the desktop's own average changes nothing there, so the batch carries no product change
 * for it. The cloud's average may differ, and has to move all the same.
 */
async function settleCosts(client: PoolClient, tenantId: string, batch: SyncBatch, ctx: Ctx) {
  const carried = new Set(batch.changes.filter((c) => c.table === 'Product' && c.op === 'UPDATE').map((c) => c.rowId));
  for (const [productId, plan] of ctx.costPlans) {
    if (carried.has(productId) || plan.cloudNewCost === plan.cloudOldCost) continue;
    await client.query(`UPDATE "Product" SET "costPrice" = $2, "priceUpdatedAt" = (now() AT TIME ZONE 'utc') WHERE "id" = $1 AND "tenantId" = $3`, [
      productId,
      plan.cloudNewCost,
      tenantId,
    ]);
    await client.query(
      `INSERT INTO "PriceHistory" ("id","productId","oldCostPrice","newCostPrice","reason","changedById","tenantId")
       VALUES (gen_random_uuid()::text, $1, $2, $3, 'Weighted average cost on goods received on a computer', $4, $5)`,
      [productId, plan.cloudOldCost, plan.cloudNewCost, plan.receivedBy ?? null, tenantId],
    );
  }
}

/**
 * Two payments (or two receipts) made apart are added together, but each side chose the status from its
 * own half. Work it out again from the combined figures, with the same rules as the website.
 */
async function settleStatuses(client: PoolClient, ctx: Ctx) {
  for (const id of ctx.paidInvoices) {
    const found = await client.query(
      `UPDATE "Invoice" SET "status" = (CASE
           WHEN "paidAmount" >= "total" - 0.01 THEN 'PAID'
           WHEN "paidAmount" > 0 THEN 'PARTIALLY_PAID'
           WHEN "dueDate" < (now() AT TIME ZONE 'utc') THEN 'OVERDUE'
           ELSE 'UNPAID' END)::"InvoiceStatus"
        WHERE "id" = $1 AND "status" <> 'CANCELLED' RETURNING "paidAmount"::text AS paid`,
      [id],
    );
    if (!found.rows[0]) continue;
    // Installments are covered in order by what has been paid.
    let left = num(found.rows[0].paid);
    const plan = await client.query(
      `SELECT "id", "amount"::text AS amount, "status"::text AS status FROM "PaymentSchedule" WHERE "invoiceId" = $1 ORDER BY "installmentNo"`,
      [id],
    );
    for (const s of plan.rows) {
      const covered = left >= num(s.amount) - 0.01;
      left = covered ? left - num(s.amount) : 0;
      if (covered === (s.status === 'PAID')) continue;
      await client.query(
        `UPDATE "PaymentSchedule" SET "status" = $2::"ScheduleStatus", "paidAt" = CASE WHEN $2 = 'PAID' THEN (now() AT TIME ZONE 'utc') END WHERE "id" = $1`,
        [s.id, covered ? 'PAID' : 'PENDING'],
      );
    }
  }
  for (const id of ctx.receivedOrders) {
    await client.query(
      `UPDATE "PurchaseOrder" po SET "status" = (CASE
           WHEN EXISTS (SELECT 1 FROM "PurchaseOrderItem" i WHERE i."purchaseOrderId" = po."id" AND i."receivedQty" < i."quantity")
           THEN 'PARTIALLY_RECEIVED' ELSE 'RECEIVED' END)::"PurchaseOrderStatus"
        WHERE po."id" = $1 AND po."status" IN ('PARTIALLY_RECEIVED', 'RECEIVED')`,
      [id],
    );
  }
}

async function recordConflict(pool: Pool, tenantId: string, batchId: string, r: Refusal) {
  await pool.query(
    `INSERT INTO "SyncConflict" ("batchId","changeSeq","tenantId","table","rowId","op","reason","detail","oldRow","newRow","cloudRow")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      batchId,
      r.change.seq,
      tenantId,
      r.change.table,
      r.change.rowId,
      r.change.op,
      r.reason,
      r.detail ?? null,
      r.change.oldRow ? JSON.stringify(r.change.oldRow) : null,
      r.change.newRow ? JSON.stringify(r.change.newRow) : null,
      r.cloudRow === undefined ? null : JSON.stringify(r.cloudRow),
    ],
  );
}

async function columnsOf(client: PoolClient, table: string, cache: Map<string, Set<string>>) {
  let cols = cache.get(table);
  if (!cols) {
    const res = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
      [table],
    );
    cols = new Set(res.rows.map((r) => r.column_name as string));
    cache.set(table, cols);
  }
  return cols;
}

/**
 * After a counter moved by a delta, the result must not be something the desktop
 * never had. It may be negative in the cloud only if it was negative there already
 * (the desktop would not have produced it). Refusing here parks the batch instead
 * of letting two offline-valid edits add up to an impossible total.
 */
function invariantViolation(table: string, cloud: Record<string, unknown>, local: Record<string, unknown>): string | null {
  const bad = (col: string) => num(cloud[col]) < 0 && num(local[col]) >= 0;
  switch (table) {
    case 'StockLevel':
      return bad('quantity') ? 'stock would go negative' : bad('reserved') ? 'reserved stock would go negative' : null;
    case 'Client':
      return bad('storeCredit') ? 'store credit would go negative' : null;
    case 'PurchaseOrderItem':
      return bad('receivedQty') || bad('returnedQty') ? 'received/returned quantity would go negative' : null;
    case 'PurchaseOrder':
    case 'Invoice':
      return num(cloud['paidAmount']) > num(cloud['total']) && num(local['paidAmount']) <= num(local['total'])
        ? 'paid amount would exceed the total'
        : null;
    default:
      return null;
  }
}

/**
 * A parent's foreign key will cascade (or null) every child row the cloud has, including rows created or
 * changed on the website while the desktop was offline, which the desktop never saw. Those would vanish
 * silently, so the batch is refused when the cloud holds a child that the batch does not itself delete
 * (or, for SET NULL, update). The desktop's own children are always accounted for: the desktop deleted
 * or nulled them too, and that is in the batch.
 */
async function guardParentDeletes(client: PoolClient, batch: SyncBatch, ctx: Ctx) {
  if (ctx.deletes.size === 0) return;
  const childrenOf = new Map<string, Array<{ child: string; col: string; rule: string }>>();
  for (const [child, list] of ctx.fks) {
    for (const fk of list) childrenOf.set(fk.parent, [...(childrenOf.get(fk.parent) ?? []), { child, col: fk.col, rule: fk.rule }]);
  }
  const updated = new Set(batch.changes.filter((c) => c.op === 'UPDATE').map((c) => `${c.table}#${c.rowId}`));
  for (const change of batch.changes) {
    if (change.op !== 'DELETE') continue;
    for (const fk of childrenOf.get(change.table) ?? []) {
      // What the batch accounts for is left out BEFORE the limit, or it could hide what comes after it.
      const known = batch.changes
        .filter((c) => c.table === fk.child && (c.op === 'DELETE' || (fk.rule === 'n' && updated.has(`${c.table}#${c.rowId}`))))
        .map((c) => c.rowId);
      const found = await client.query(
        `SELECT "id" FROM ${q(fk.child)} WHERE ${q(fk.col)} = $1 AND "id" <> $1 AND NOT ("id" = ANY($2::text[])) LIMIT 100`,
        [change.rowId, known],
      );
      const unknown = (found.rows as Array<{ id: string }>).map((r) => r.id);
      if (unknown.length > 0) {
        throw new Refusal(
          change,
          'CASCADE_LOSS',
          `deleting ${change.table}#${change.rowId} would also ${fk.rule === 'c' ? 'delete' : 'detach'} ${unknown.length}+ ${fk.child} row(s) that exist only in the cloud`,
          { child: fk.child, column: fk.col, ids: unknown.slice(0, 20) },
        );
      }
    }
  }
}

/**
 * Every skipped cascade must really have happened in the cloud. If the cloud's foreign key did
 * not do what the desktop's did, the two would silently diverge, so the batch is refused.
 */
async function verifyCascades(client: PoolClient, batch: SyncBatch, ctx: Ctx) {
  for (const change of ctx.cascaded) {
    const found = await client.query(`SELECT pg_temp.sync_encode(to_jsonb(t), $2) AS row FROM ${q(change.table)} t WHERE t."id" = $1`, [change.rowId, q(change.table)]);
    const row = found.rows[0]?.row as Record<string, unknown> | undefined;
    if (change.op === 'DELETE') {
      if (row) {
        throw new Refusal(change, 'CASCADE_MISMATCH', `${change.table}#${change.rowId} was deleted by a cascade on the desktop but still exists in the cloud`, row);
      }
      continue;
    }
    if (!row) {
      // Removed by a later delete in this same batch is fine.
      if (batch.changes.some((c) => c.op === 'DELETE' && c.table === change.table && c.rowId === change.rowId)) continue;
      throw new Refusal(change, 'CASCADE_MISMATCH', `${change.table}#${change.rowId} is missing in the cloud`);
    }
    const before = change.oldRow ?? {};
    const after = change.newRow ?? {};
    for (const col of Object.keys(after)) {
      if (JSON.stringify(before[col]) === JSON.stringify(after[col])) continue;
      if (JSON.stringify(row[col]) !== JSON.stringify(after[col])) {
        throw new Refusal(change, 'CASCADE_MISMATCH', `${change.table}#${change.rowId}.${col} was changed by a cascade on the desktop but not in the cloud`, row);
      }
    }
  }
}

async function applyChange(client: PoolClient, tenantId: string, change: SyncChangeRow, ctx: Ctx) {
  if (!(SYNC_ALLOWED_TABLES as readonly string[]).includes(change.table)) {
    throw new Refusal(change, 'TABLE_NOT_ALLOWED', change.table);
  }
  if (change.table === 'Setting') {
    for (const row of [change.oldRow, change.newRow]) {
      if (row && DEVICE_LOCAL_SETTING_KEY.test(String(row['key']))) throw new Refusal(change, 'TABLE_NOT_ALLOWED', `Setting ${String(row['key'])} is device-local`);
    }
  }
  // Every row, before and after, must belong to the caller's store.
  for (const row of [change.oldRow, change.newRow]) {
    if (row && row['tenantId'] !== tenantId) {
      throw new Refusal(change, 'TENANT_MISMATCH', `${change.table}#${change.rowId}`);
    }
  }

  // Made by ON DELETE CASCADE / SET NULL on the desktop: the cloud performs the same action when it
  // applies the parent's delete. Replaying it would collide with that, so it is only checked afterwards.
  if (change.op !== 'INSERT' && isCascadeInduced(change, ctx)) {
    ctx.cascaded.push(change);
    return;
  }

  // An installment marked by a payment is worked out again with its invoice.
  if (change.table === 'PaymentSchedule' && change.op === 'UPDATE' && ctx.paidInvoices.has(String(change.newRow?.['invoiceId']))) {
    if (changed(change).every((c) => c === 'status' || c === 'paidAt')) return;
  }

  const cols = await columnsOf(client, change.table, ctx.columns);
  const T = q(change.table);
  const counters = (COUNTER_COLUMNS[change.table] ?? []).filter((c) => cols.has(c));
  const plan = change.table === 'Product' ? ctx.costPlans.get(change.rowId) : undefined;
  let derived = false;
  if (change.table === 'Invoice' && change.op === 'UPDATE' && ctx.paidInvoices.has(change.rowId)) {
    const now = await client.query(`SELECT "status"::text AS status FROM "Invoice" WHERE "id" = $1 FOR UPDATE`, [change.rowId]);
    derived = [change.oldRow?.['status'], change.newRow?.['status'], now.rows[0]?.status].every((s) => PAYMENT_STATUSES.includes(String(s)));
  }
  // Columns that are not compared for "unchanged since the desktop saw it".
  const skip = change.op === 'UPDATE' ? [...counters, ...(plan ? ['costPrice', 'priceUpdatedAt'] : []), ...(derived ? ['status'] : [])] : [];

  const oldJson = change.oldRow ? JSON.stringify(change.oldRow) : null;
  const newJson = change.newRow ? JSON.stringify(change.newRow) : null;

  // Current cloud row, locked, and whether it still equals what the desktop saw.
  // Both sides are compared in the wire format (see normalize.ts): numbers as trimmed strings, JSON columns as text.
  const probe = await client.query(
    `SELECT pg_temp.sync_encode(to_jsonb(t), $5) AS row,
            ($2::jsonb IS NOT NULL AND (pg_temp.sync_encode(to_jsonb(t), $5) - $4::text[]) = (pg_temp.sync_numnorm($2::jsonb, $5) - $4::text[])) AS same_as_old,
            ($3::jsonb IS NOT NULL AND pg_temp.sync_encode(to_jsonb(t), $5) = pg_temp.sync_numnorm($3::jsonb, $5)) AS same_as_new
       FROM ${T} t WHERE t."id" = $1 FOR UPDATE`,
    [change.rowId, oldJson, newJson, skip, T],
  );
  const cloud = probe.rows[0] as { row: unknown; same_as_old: boolean; same_as_new: boolean } | undefined;

  try {
    if (change.op === 'INSERT') {
      if (cloud) {
        if (cloud.same_as_new) return; // already there, identical: nothing to do
        throw new Refusal(change, 'ROW_EXISTS', `${change.table}#${change.rowId} already exists with different data`, cloud.row);
      }
      let row = change.newRow as Record<string, unknown>;
      // The desktop's cost-history line describes ITS averaging; record the cloud's.
      const hist = change.table === 'PriceHistory' ? ctx.costPlans.get(String(row['productId'])) : undefined;
      if (hist && String(row['newCostPrice']) === hist.localNewCost) {
        row = { ...row, oldCostPrice: String(hist.cloudOldCost), newCostPrice: String(hist.cloudNewCost) };
      }
      // Only what the desktop sent: a column added since it wrote the row takes its default.
      const sent = Object.keys(row).filter((c) => cols.has(c)).map((c) => `"${c}"`).join(', ');
      await client.query(
        `INSERT INTO ${T} (${sent}) SELECT ${sent} FROM jsonb_populate_record(null::${T}, pg_temp.sync_decode($1::jsonb, $2))`,
        [JSON.stringify(row), T],
      );
      return;
    }

    if (!cloud) {
      throw new Refusal(change, 'ROW_MISSING', `${change.table}#${change.rowId} no longer exists in the cloud`);
    }
    let keep: string[] = [];
    if (!cloud.same_as_old) {
      // A job's mark against a row someone has since worked on: the cloud's row is the better one.
      if (await isOnlyAutoMark(client, change)) return;
      const marked = await columnsMarkedByCloud(client, change, skip);
      if (!marked) {
        throw new Refusal(
          change,
          'CLOUD_CHANGED',
          `${change.table}#${change.rowId} was changed in the cloud since it was copied`,
          cloud.row,
        );
      }
      keep = marked;
    }

    if (change.op === 'DELETE') {
      await client.query(`DELETE FROM ${T} WHERE "id" = $1`, [change.rowId]);
      return;
    }

    const plain = Object.keys(change.newRow ?? {}).filter((c) => cols.has(c) && !skip.includes(c) && !keep.includes(c));
    const sets = [
      ...plain.map((c) => `${q(c)} = r.${q(c)}`),
      ...counters.map((c) => `${q(c)} = t.${q(c)} + (r.${q(c)} - o.${q(c)})`),
      ...(plan ? [`"costPrice" = ${plan.cloudNewCost}`, `"priceUpdatedAt" = GREATEST(t."priceUpdatedAt", r."priceUpdatedAt")`] : []),
    ].join(', ');
    const updated = await client.query(
      `UPDATE ${T} t SET ${sets}
         FROM (SELECT (jsonb_populate_record(null::${T}, pg_temp.sync_decode($2::jsonb, $4))).*) r,
              (SELECT (jsonb_populate_record(null::${T}, pg_temp.sync_decode($3::jsonb, $4))).*) o
        WHERE t."id" = $1 RETURNING pg_temp.sync_encode(to_jsonb(t), $4) AS row`,
      [change.rowId, newJson, oldJson, T],
    );
    if (counters.length > 0) {
      const why = invariantViolation(change.table, updated.rows[0].row, change.newRow as Record<string, unknown>);
      if (why) throw new Refusal(change, 'INVARIANT', `${change.table}#${change.rowId}: ${why}`, updated.rows[0].row);
    }
  } catch (err) {
    if (err instanceof Refusal) throw err;
    // A database rule (unique, foreign key, check) refused it. Surface as a parked change.
    const pg = err as { code?: string; message?: string };
    if (pg.code && /^(23|22|42)/.test(pg.code)) {
      throw new Refusal(change, 'DB_ERROR', pg.message ?? pg.code);
    }
    throw err;
  }
}

/** Which of these batch ids the cloud has already applied. Used for crash recovery. */
export async function appliedBatchIds(pool: Pool, tenantId: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const res = await pool.query(`SELECT "id" FROM "SyncAppliedBatch" WHERE "tenantId" = $1 AND "id" = ANY($2::text[])`, [
    tenantId,
    ids,
  ]);
  return res.rows.map((r) => r.id as string);
}
