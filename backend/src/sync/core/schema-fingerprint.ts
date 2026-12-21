import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool | PoolClient, 'query'>;

/**
 * Sync's own bookkeeping differs by side by design and is not part of the business schema. `desktop_migrations`
 * is the PC's record of applied files (desktop/src/migrations.ts). Exact names only, so no business table can hide.
 */
const EXCLUDED = `(table_name NOT LIKE 'Sync%' AND table_name NOT IN ('NumberLease', 'DeviceCredential', 'desktop_migrations'))`;

/**
 * SHA-256 over a canonical description of the `public` schema: columns (type,
 * nullability, default, precision), enums with their value order, indexes, and
 * foreign-key / CHECK constraints.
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
      WHERE schemaname = 'public' AND tablename NOT LIKE 'Sync%' AND tablename NOT IN ('NumberLease', 'DeviceCredential', 'desktop_migrations')
      ORDER BY tablename, indexname`,
  );
  // Foreign keys (with their ON DELETE / ON UPDATE actions) and CHECK rules: the cloud replays a
  // parent's cascade itself, so both sides must define it identically.
  const cons = await db.query(
    `SELECT c.conrelid::regclass::text AS tbl, c.conname, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace AND n.nspname = 'public'
      WHERE c.contype IN ('f', 'c') AND c.conrelid::regclass::text !~ '^"?(Sync|NumberLease|DeviceCredential)'
      ORDER BY 1, 2`,
  );
  return createHash('sha256')
    .update(JSON.stringify({ cols: cols.rows, enums: enums.rows, idx: idx.rows, cons: cons.rows }))
    .digest('hex');
}
