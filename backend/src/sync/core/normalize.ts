import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool | PoolClient, 'query'>;

/**
 * The wire format of a row. A row travels as JSON, and JavaScript would damage
 * two things on the way: numbers (money and counters lose digits past 2^53) and
 * the contents of JSON columns (a 20-digit number inside one is rounded, and a
 * bare number in one would be mistaken for a decimal column). So, by the type of
 * each column in the database's own catalog:
 *
 *   numeric columns  -> a decimal STRING with trailing zeros trimmed ("12.5")
 *   json / jsonb     -> its exact JSON TEXT, as one string
 *   everything else  -> unchanged
 *
 * Three functions, all created as pg_temp objects (they live only on the
 * connection that asked for them, so neither database needs a permanent object):
 *
 *   sync_numnorm  numbers -> trimmed decimal strings. Idempotent, accepts a raw number or a string.
 *   sync_encode   sync_numnorm + json columns -> text. What a row looks like on the wire.
 *   sync_decode   the inverse for json columns, just before a wire row is inserted.
 *
 * `tbl` is a quoted table name ('"Setting"'), resolved through pg_attribute.
 * Trimming zeros makes 12.50 and 12.5 the same value on both sides.
 */
export const NORM_FN_SQL = `
CREATE OR REPLACE FUNCTION pg_temp.sync_numnorm(j jsonb, tbl text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN j IS NULL OR jsonb_typeof(j) <> 'object' THEN j
    ELSE COALESCE(
      (SELECT jsonb_object_agg(
                e.k,
                CASE WHEN jsonb_typeof(e.v) IN ('number', 'string')
                          AND a.atttypid IN ('int2'::regtype, 'int4'::regtype, 'int8'::regtype, 'numeric'::regtype, 'float4'::regtype, 'float8'::regtype)
                     THEN to_jsonb(trim_scale((e.v #>> '{}')::numeric)::text)
                     ELSE e.v END)
         FROM jsonb_each(j) AS e(k, v)
         LEFT JOIN pg_attribute a ON a.attrelid = tbl::regclass AND a.attname = e.k AND NOT a.attisdropped),
      '{}'::jsonb)
  END
$$;

CREATE OR REPLACE FUNCTION pg_temp.sync_encode(j jsonb, tbl text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN j IS NULL OR jsonb_typeof(j) <> 'object' THEN j
    ELSE COALESCE(
      (SELECT jsonb_object_agg(
                e.k,
                CASE WHEN a.atttypid IN ('json'::regtype, 'jsonb'::regtype) AND jsonb_typeof(e.v) <> 'null'
                     THEN to_jsonb(e.v::text)
                     ELSE e.v END)
         FROM jsonb_each(pg_temp.sync_numnorm(j, tbl)) AS e(k, v)
         LEFT JOIN pg_attribute a ON a.attrelid = tbl::regclass AND a.attname = e.k AND NOT a.attisdropped),
      '{}'::jsonb)
  END
$$;

CREATE OR REPLACE FUNCTION pg_temp.sync_decode(j jsonb, tbl text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN j IS NULL OR jsonb_typeof(j) <> 'object' THEN j
    ELSE COALESCE(
      (SELECT jsonb_object_agg(
                e.k,
                CASE WHEN a.atttypid IN ('json'::regtype, 'jsonb'::regtype) AND jsonb_typeof(e.v) = 'string'
                     THEN (e.v #>> '{}')::jsonb
                     ELSE e.v END)
         FROM jsonb_each(j) AS e(k, v)
         LEFT JOIN pg_attribute a ON a.attrelid = tbl::regclass AND a.attname = e.k AND NOT a.attisdropped),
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
