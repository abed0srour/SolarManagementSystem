import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool | PoolClient, 'query'>;

/**
 * Numbers in a JSON row lose precision the moment JavaScript parses them
 * (12-digit money, big counters). Rows therefore travel with every number as
 * a string, and are compared the same way on both sides.
 *
 * Created as a pg_temp function: it lives only on the connection that asked for
 * it, so the cloud database needs no new permanent object.
 *
 * Trailing zeros are trimmed (12.50 and 12.5 are the same value) so a value that
 * was rounded somewhere on the way still compares equal to its exact original.
 */
export const NORM_FN_SQL = `
CREATE OR REPLACE FUNCTION pg_temp.sync_norm(j jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN j IS NULL OR jsonb_typeof(j) <> 'object' THEN j
    ELSE COALESCE(
      (SELECT jsonb_object_agg(e.k, CASE WHEN jsonb_typeof(e.v) = 'number' THEN to_jsonb(trim_scale((e.v #>> '{}')::numeric)::text) ELSE e.v END)
         FROM jsonb_each(j) AS e(k, v)),
      '{}'::jsonb)
  END
$$`;

export const installNorm = (db: Queryable) => db.query(NORM_FN_SQL);

/**
 * Columns that hold a running total. They are applied as "add the difference
 * the desktop made", never copied as a whole value, so a change made in the
 * cloud while the desktop was offline is added to rather than overwritten.
 */
export const COUNTER_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  StockLevel: ['quantity', 'reserved'],
  Client: ['storeCredit'],
  PurchaseOrder: ['paidAmount', 'returnedAmount'],
  PurchaseOrderItem: ['receivedQty', 'returnedQty'],
  Invoice: ['paidAmount'],
};
