import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { installNorm } from './normalize';
import { schemaFingerprint } from './schema-fingerprint';
import { dependencyOrder, SNAPSHOT_TABLES } from './sync-tables';

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
export const md5 = (s: string) => createHash('md5').update(s).digest('hex');

/**
 * The snapshot is a stream of NDJSON records, one JSON object per line:
 *
 *   begin  { t, snapshot, xmin, fingerprint, tenantId, tables, chunkSize }
 *   chunk  { t, n, table, rows: [wire rows], sum }      n counts up from 1 across the whole stream
 *   table  { t, table, rows, digest }                   after the last chunk of that table
 *   end    { t, chunks, tables }
 *
 * `sum` is the md5 of the chunk's rows; `digest` is a count and an order-independent hash of every
 * row of that table, computed by the database itself in the same snapshot, so the desktop can check
 * what it stored (not just what it received) against what the cloud held.
 */
export type SnapshotRecord =
  | { t: 'begin'; snapshot: string; xmin: string; fingerprint: string; tenantId: string; tables: string[]; chunkSize: number }
  | { t: 'chunk'; n: number; table: string; rows: Record<string, unknown>[]; sum: string }
  | { t: 'table'; table: string; rows: number; digest: string }
  | { t: 'end'; chunks: number; tables: number };

export const chunkSum = (rows: unknown[]) => md5(JSON.stringify(rows));

/** The column a table is filtered to a store by. The Tenant table is the store itself. */
export const tenantColumn = (table: string) => (table === 'Tenant' ? 'id' : 'tenantId');

/**
 * Row count and an order-independent hash of a table's rows in the wire format. Run on both
 * sides: equal results mean the same rows with the same values. Needs installNorm() on the
 * connection. Always evaluated in UTC so a timezone setting cannot change how a timestamp prints.
 */
export function digestSql(table: string, where = ''): string {
  return `SELECT count(*)::text AS n,
                 COALESCE(sum(('x' || substr(md5(pg_temp.sync_encode(to_jsonb(t), '${q(table).replace(/'/g, "''")}')::text), 1, 15))::bit(60)::bigint::numeric), 0)::text AS digest
            FROM ${q(table)} t ${where}`;
}

/** Foreign-key edges between tables, for ordering. */
export async function foreignKeyEdges(db: Pick<Pool | PoolClient, 'query'>) {
  const r = await db.query(
    `SELECT replace(c.conrelid::regclass::text, '"', '') AS child, replace(c.confrelid::regclass::text, '"', '') AS parent
       FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE c.contype = 'f' AND n.nspname = 'public'`,
  );
  return r.rows as Array<{ child: string; parent: string }>;
}

export interface SnapshotOptions {
  chunkSize?: number;
  /** Test seam: runs after each chunk is produced, while the snapshot transaction is still open. */
  afterChunk?: (n: number, table: string) => Promise<void>;
}

/**
 * Cloud side: one store's data, as of one instant.
 *
 * Everything is read inside a single REPEATABLE READ transaction, so all tables show the same moment
 * even though writes continue on the website. That moment's transaction snapshot is returned as
 * `snapshot` (xmin:xmax:in-flight ids). The change feed (feed.ts) is keyed by the same transaction ids,
 * so "everything the snapshot does not contain" is exactly "feed entries whose transaction is not
 * visible in `snapshot`": no gap and no duplicate between the two.
 */
export class SnapshotService {
  constructor(
    private readonly pool: Pool,
    private readonly options: SnapshotOptions = {},
  ) {}

  async *stream(tenantId: string): AsyncGenerator<string> {
    const chunkSize = this.options.chunkSize ?? 1000;
    const client = await this.pool.connect();
    try {
      await installNorm(client); // temp functions need a writable transaction, so before the read-only one
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query(`SET LOCAL TIME ZONE 'UTC'`);
      const snap = await client.query(`SELECT pg_current_snapshot()::text AS snapshot, pg_snapshot_xmin(pg_current_snapshot())::text AS xmin`);
      const fingerprint = await schemaFingerprint(client);
      const order = dependencyOrder(await foreignKeyEdges(client), SNAPSHOT_TABLES);
      const line = (r: SnapshotRecord) => JSON.stringify(r) + '\n';

      yield line({ t: 'begin', snapshot: snap.rows[0].snapshot, xmin: snap.rows[0].xmin, fingerprint, tenantId, tables: order, chunkSize });

      let n = 0;
      for (const table of order) {
        const col = tenantColumn(table);
        const T = q(table);
        const wireTable = T.replace(/'/g, "''");
        let last: string | null = null;
        for (;;) {
          // Keyset paging inside one snapshot is stable: the rows cannot change under it.
          const page: { rows: Array<{ id: string; row: Record<string, unknown> }> } = await client.query(
            `SELECT t."id" AS id, pg_temp.sync_encode(to_jsonb(t), '${wireTable}') AS row
               FROM ${T} t WHERE t.${q(col)} = $1 AND ($2::text IS NULL OR t."id" > $2) ORDER BY t."id" LIMIT ${chunkSize}`,
            [tenantId, last],
          );
          if (page.rows.length === 0) break;
          last = page.rows[page.rows.length - 1].id;
          const rows = page.rows.map((r) => r.row);
          n++;
          yield line({ t: 'chunk', n, table, rows, sum: chunkSum(rows) });
          if (this.options.afterChunk) await this.options.afterChunk(n, table);
          if (page.rows.length < chunkSize) break;
        }
        const d = await client.query(digestSql(table, `WHERE t.${q(col)} = $1`), [tenantId]);
        yield line({ t: 'table', table, rows: Number(d.rows[0].n), digest: d.rows[0].digest });
      }
      yield line({ t: 'end', chunks: n, tables: order.length });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }
}
