import type { Pool } from 'pg';
import { installNorm } from './normalize';
import { tenantColumn } from './snapshot';
import { SNAPSHOT_TABLES } from './sync-tables';
import { FeedChange, FeedRequest, FeedResponse, RowsRequestItem, RowsResponse } from './types';

/** How long the website keeps its change history for PCs to download. */
export const FEED_KEEP_DAYS = 90;
/** A row of this "table" holds the newest transaction whose changes were thrown away for that store. */
const PRUNED = '_pruned';

/** The most rows one request may ask for. A reply that left some out would read as "deleted". */
export const ROWS_AT_ONCE = 1000;

/** The PC has been away longer than the history is kept: it must load a fresh copy. */
export class FeedExpiredError extends Error {
  constructor() {
    super('The changes since this computer last synced are no longer kept');
  }
}

/** Delete history older than `days`, remembering per store how far it now reaches. Returns the rows deleted. */
export async function pruneFeed(pool: Pool, days = FEED_KEEP_DAYS): Promise<number> {
  const client = await pool.connect();
  try {
    if (!(await client.query(`SELECT to_regclass('"SyncFeed"') AS t`)).rows[0].t) return 0;
    await client.query('BEGIN');
    const gone = await client.query(
      `WITH gone AS (
         DELETE FROM "SyncFeed" WHERE "table" <> $1 AND "createdAt" < now() - make_interval(days => $2) RETURNING "tenantId", "txid"
       ), mark AS (
         INSERT INTO "SyncFeed" ("txid", "table", "op", "rowId", "tenantId")
         SELECT max("txid"), $1, 'DELETE', $1, "tenantId" FROM gone WHERE "tenantId" IS NOT NULL GROUP BY "tenantId"
       )
       SELECT count(*)::int AS n FROM gone`,
      [PRUNED, days],
    );
    // One marker a store is enough: the furthest.
    await client.query(
      `DELETE FROM "SyncFeed" a USING "SyncFeed" b
        WHERE a."table" = $1 AND b."table" = $1 AND a."tenantId" = b."tenantId" AND (a."txid", a."seq") < (b."txid", b."seq")`,
      [PRUNED],
    );
    await client.query('COMMIT');
    return gone.rows[0].n as number;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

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
    // The cursor promises "everything older than this is received": thrown-away history at or after it was not.
    const lost = await client.query(`SELECT 1 FROM "SyncFeed" WHERE "tenantId" = $1 AND "table" = $2 AND "txid" >= $3::bigint LIMIT 1`, [tenantId, PRUNED, req.cursor]);
    if (lost.rowCount) throw new FeedExpiredError();
    const upper = req.upper ?? ((await client.query(`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x`)).rows[0].x as string);
    if (BigInt(upper) <= BigInt(req.cursor)) return { upper: req.cursor, changes: [], done: true };

    // Each entry is answered with the row's NEWEST state: a later window can hold an older change (its
    // transaction started first), and sending that as it was would put the old value back on the PC.
    const res = await client.query(
      `WITH page AS (
         SELECT "seq", "table", "rowId", "origin"
           FROM "SyncFeed"
          WHERE "tenantId" = $1 AND "table" <> '${PRUNED}' AND "txid" >= $2::bigint AND "txid" < $3::bigint AND "seq" > $4::bigint
            AND ($5::text IS NULL OR NOT pg_visible_in_snapshot("txid"::text::xid8, $5::pg_snapshot))
          ORDER BY "seq" LIMIT ${limit}
       ), newest AS (
         SELECT DISTINCT ON (f."table", f."rowId") f."table", f."rowId", f."op", f."newRow"
           FROM "SyncFeed" f
          WHERE f."tenantId" = $1 AND (f."table", f."rowId") IN (SELECT "table", "rowId" FROM page)
          ORDER BY f."table", f."rowId", f."seq" DESC
       )
       SELECT p."seq"::text AS seq, p."table", n."op", p."rowId", p."origin",
              pg_temp.sync_encode(n."newRow", quote_ident(p."table")) AS row
         FROM page p JOIN newest n ON n."table" = p."table" AND n."rowId" = p."rowId"
        ORDER BY p."seq"`,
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
      const ids = item.ids;
      if (ids.length > ROWS_AT_ONCE) throw new Error(`no more than ${ROWS_AT_ONCE} rows of a table may be asked for at once`);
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
