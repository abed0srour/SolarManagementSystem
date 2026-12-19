import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool | PoolClient, 'query'>;

/** Sync's own bookkeeping differs by side by design and is not part of the business schema. */
const EXCLUDED = `(table_name NOT LIKE 'Sync%' AND table_name <> 'NumberLease')`;

/**
 * SHA-256 over a canonical description of the `public` schema: columns (type,
 * nullability, default, precision), enums with their value order, and indexes.
 * Equal fingerprints mean the two databases accept the same rows; a push
 * between unequal ones is refused.
 */
export async function schemaFingerprint(db: Queryable): Promise<string> {
  const cols = await db.query(
    `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default,
            character_maximum_length, numeric_precision, numeric_scale, datetime_precision
       FROM information_schema.columns
      WHERE table_schema = 'public' AND ${EXCLUDED}
      ORDER BY table_name, column_name`,
  );
  const enums = await db.query(
    `SELECT t.typname, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS labels
       FROM pg_type t
       JOIN pg_enum e ON e.enumtypid = t.oid
       JOIN pg_namespace n ON n.oid = t.typnamespace AND n.nspname = 'public'
      GROUP BY t.typname ORDER BY t.typname`,
  );
  const idx = await db.query(
    `SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename NOT LIKE 'Sync%' AND tablename <> 'NumberLease'
      ORDER BY tablename, indexname`,
  );
  return createHash('sha256')
    .update(JSON.stringify({ cols: cols.rows, enums: enums.rows, idx: idx.rows }))
    .digest('hex');
}
