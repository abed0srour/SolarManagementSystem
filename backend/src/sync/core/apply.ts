import type { Pool, PoolClient } from 'pg';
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
  /** What the desktop computed. Used to find its PriceHistory row, never written. */
  localNewCost: string;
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
}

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
        fks: deletes.size > 0 ? await loadForeignKeys(client) : new Map(),
      };
      await guardParentDeletes(client, batch, ctx);
      for (const change of batch.changes) {
        await applyChange(client, tenantId, change, ctx);
      }

      await verifyCascades(client, batch, ctx);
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
 * For every product whose cost the desktop changed because it received stock,
 * work out what the cost should be against the CLOUD's stock and cost, using the
 * same formula the website uses.
 *
 * The desktop's answer cannot be copied: it was averaged against the desktop's
 * stock, which may differ from the cloud's after a sale or receipt made there.
 * What transfers is the inbound unit cost, which is backed out of the desktop's
 * own before/after figures.
 */
async function planCosts(client: PoolClient, batch: SyncBatch): Promise<Map<string, CostPlan>> {
  const plans = new Map<string, CostPlan>();
  for (const c of batch.changes) {
    if (c.table !== 'Product' || c.op !== 'UPDATE' || !c.oldRow || !c.newRow || !c.meta?.onHandBefore) continue;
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

    const row = await client.query(
      `SELECT p."costPrice"::text AS cost,
              (SELECT COALESCE(sum(s."quantity"), 0) FROM "StockLevel" s WHERE s."productId" = p."id")::text AS on_hand
         FROM "Product" p WHERE p."id" = $1`,
      [c.rowId],
    );
    if (!row.rows[0]) continue; // the product is gone; the UPDATE itself will be refused as ROW_MISSING
    const cloudOld = num(row.rows[0].cost);
    plans.set(c.rowId, {
      localNewCost: String(c.newRow['costPrice']),
      cloudOldCost: cloudOld,
      cloudNewCost: weightedAverageCost({
        onHand: num(row.rows[0].on_hand),
        oldCost: cloudOld,
        receivedQty: received,
        receivedUnitCost: unitCost,
      }),
    });
  }
  return plans;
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
      const found = await client.query(`SELECT "id" FROM ${q(fk.child)} WHERE ${q(fk.col)} = $1 AND "id" <> $1 LIMIT 100`, [change.rowId]);
      const unknown = (found.rows as Array<{ id: string }>)
        .map((r) => r.id)
        .filter((id) => !ctx.deletes.has(`${fk.child}#${id}`) && !(fk.rule === 'n' && updated.has(`${fk.child}#${id}`)));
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

  const cols = await columnsOf(client, change.table, ctx.columns);
  const T = q(change.table);
  const counters = (COUNTER_COLUMNS[change.table] ?? []).filter((c) => cols.has(c));
  const plan = change.table === 'Product' ? ctx.costPlans.get(change.rowId) : undefined;
  // Columns that are not compared for "unchanged since the desktop saw it".
  const skip = change.op === 'UPDATE' ? [...counters, ...(plan ? ['costPrice'] : [])] : [];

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
      ...(plan ? [`"costPrice" = ${plan.cloudNewCost}`] : []),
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
