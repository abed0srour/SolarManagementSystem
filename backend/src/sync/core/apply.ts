import type { Pool, PoolClient } from 'pg';
import { schemaFingerprint } from './schema-fingerprint';
import { PushResult, SYNC_ALLOWED_TABLES, SyncBatch, SyncChangeRow } from './types';

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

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
 * Nothing is ever overwritten blindly: an UPDATE or DELETE is only applied when
 * the cloud row still equals the row the desktop saw before its change.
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

    await client.query('BEGIN');
    try {
      // `true` = transaction-local, so it cannot leak to the next user of the pooled connection.
      await client.query(`SELECT set_config('sync.applying', 'on', true)`);

      const claim = await client.query(
        `INSERT INTO "SyncAppliedBatch" ("id", "deviceId", "tenantId", "changeCount", "schemaFingerprint")
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("id") DO NOTHING RETURNING "id"`,
        [batch.id, batch.deviceId, tenantId, batch.changes.length, batch.schemaFingerprint],
      );
      if (claim.rowCount === 0) {
        await client.query('ROLLBACK');
        return { status: 'DUPLICATE' };
      }

      const columnCache = new Map<string, Set<string>>();
      for (const change of batch.changes) {
        await applyChange(client, tenantId, change, columnCache);
      }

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
      JSON.stringify(r.change.oldRow),
      JSON.stringify(r.change.newRow),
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

async function applyChange(
  client: PoolClient,
  tenantId: string,
  change: SyncChangeRow,
  columnCache: Map<string, Set<string>>,
) {
  if (!(SYNC_ALLOWED_TABLES as readonly string[]).includes(change.table)) {
    throw new Refusal(change, 'TABLE_NOT_ALLOWED', change.table);
  }
  // Every row, before and after, must belong to the caller's store.
  for (const row of [change.oldRow, change.newRow]) {
    if (row && row['tenantId'] !== tenantId) {
      throw new Refusal(change, 'TENANT_MISMATCH', `${change.table}#${change.rowId}`);
    }
  }

  const cols = await columnsOf(client, change.table, columnCache);
  const T = q(change.table);

  // Current cloud row, locked, and whether it still equals what the desktop saw.
  const probe = await client.query(
    `SELECT to_jsonb(t) AS row, ($2::jsonb IS NOT NULL AND to_jsonb(t) = $2::jsonb) AS same_as_old,
            ($3::jsonb IS NOT NULL AND to_jsonb(t) = $3::jsonb) AS same_as_new
       FROM ${T} t WHERE t."id" = $1 FOR UPDATE`,
    [change.rowId, JSON.stringify(change.oldRow), JSON.stringify(change.newRow)],
  );
  const cloud = probe.rows[0] as { row: unknown; same_as_old: boolean; same_as_new: boolean } | undefined;

  try {
    if (change.op === 'INSERT') {
      if (cloud) {
        if (cloud.same_as_new) return; // already there, identical: nothing to do
        throw new Refusal(change, 'ROW_EXISTS', `${change.table}#${change.rowId} already exists with different data`, cloud.row);
      }
      await client.query(`INSERT INTO ${T} SELECT (jsonb_populate_record(null::${T}, $1::jsonb)).*`, [
        JSON.stringify(change.newRow),
      ]);
      return;
    }

    if (!cloud) {
      throw new Refusal(change, 'ROW_MISSING', `${change.table}#${change.rowId} no longer exists in the cloud`);
    }
    if (!cloud.same_as_old) {
      throw new Refusal(
        change,
        'CLOUD_CHANGED',
        `${change.table}#${change.rowId} was changed in the cloud since it was copied`,
        cloud.row,
      );
    }

    if (change.op === 'DELETE') {
      await client.query(`DELETE FROM ${T} WHERE "id" = $1`, [change.rowId]);
      return;
    }

    const setCols = Object.keys(change.newRow ?? {}).filter((c) => cols.has(c));
    const sets = setCols.map((c) => `${q(c)} = r.${q(c)}`).join(', ');
    await client.query(
      `UPDATE ${T} t SET ${sets} FROM (SELECT (jsonb_populate_record(null::${T}, $2::jsonb)).*) r WHERE t."id" = $1`,
      [change.rowId, JSON.stringify(change.newRow)],
    );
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
