import type { Pool } from 'pg';
import { installNorm } from './normalize';
import { tenantColumn } from './snapshot';
import { SNAPSHOT_TABLES } from './sync-tables';
import { FeedChange, FeedRequest, FeedResponse, RowsRequestItem, RowsResponse } from './types';

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
const isNum = (s: unknown): s is string => typeof s === 'string' && /^\d+$/.test(s);

/**
 * Cloud side of the pull: the changes made to one store since the desktop's cursor.
 *
 * The cursor is a transaction id X meaning "I have every change from transactions older than X". A page
 * is read from a window [cursor, upper) where `upper` is the oldest transaction still running right
 * now: every transaction below it has finished, so no change can later appear inside the window. That
 * is what makes the cursor safe (a plain counter is not: it is handed out before commit).
 *
 * Pages inside a window are ordered by change number, which for any one row is the true order of its
 * changes (a row is locked until its writer commits). `snapshot` removes what a snapshot already holds.
 */
export async function readFeed(pool: Pool, tenantId: string, req: FeedRequest): Promise<FeedResponse> {
  if (!isNum(req.cursor)) throw new Error('feed cursor must be a transaction id');
  if (req.upper != null && !isNum(req.upper)) throw new Error('feed upper must be a transaction id');
  if (req.afterSeq != null && !isNum(req.afterSeq)) throw new Error('feed afterSeq must be a number');
  const limit = Math.min(Math.max(req.limit ?? 500, 1), 5000);

  const client = await pool.connect();
  try {
    await installNorm(client);
    const upper = req.upper ?? ((await client.query(`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x`)).rows[0].x as string);
    if (BigInt(upper) <= BigInt(req.cursor)) return { upper: req.cursor, changes: [], done: true };

    const res = await client.query(
      `SELECT "seq"::text AS seq, "table", "op", "rowId", "origin",
              pg_temp.sync_encode("newRow", quote_ident("table")) AS row
         FROM "SyncFeed"
        WHERE "tenantId" = $1 AND "txid" >= $2::bigint AND "txid" < $3::bigint AND "seq" > $4::bigint
          AND ($5::text IS NULL OR NOT pg_visible_in_snapshot("txid"::text::xid8, $5::pg_snapshot))
        ORDER BY "seq" LIMIT ${limit}`,
      [tenantId, req.cursor, upper, req.afterSeq ?? '0', req.snapshot ?? null],
    );
    const changes: FeedChange[] = res.rows.map((r) => ({ seq: r.seq, table: r.table, op: r.op, rowId: r.rowId, row: r.row, origin: r.origin }));
    return { upper, changes, done: changes.length < limit };
  } finally {
    client.release();
  }
}

/** The current cloud row for each requested id (omitted when it no longer exists). Used to settle deferred rows. */
export async function readRows(pool: Pool, tenantId: string, items: RowsRequestItem[]): Promise<RowsResponse> {
  const out: RowsResponse = {};
  const client = await pool.connect();
  try {
    await installNorm(client);
    for (const item of items) {
      if (!(SNAPSHOT_TABLES as readonly string[]).includes(item.table)) throw new Error(`table not synced: ${item.table}`);
      const ids = item.ids.slice(0, 1000);
      const T = q(item.table);
      const res = await client.query(
        `SELECT t."id" AS id, pg_temp.sync_encode(to_jsonb(t), $3) AS row FROM ${T} t WHERE t.${q(tenantColumn(item.table))} = $1 AND t."id" = ANY($2::text[])`,
        [tenantId, ids, T],
      );
      out[item.table] = Object.fromEntries(res.rows.map((r) => [r.id as string, r.row]));
    }
    return out;
  } finally {
    client.release();
  }
}
