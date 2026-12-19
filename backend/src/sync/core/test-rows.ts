import type { Pool } from 'pg';
import { dependencyOrder, PUSHED_TABLES } from './sync-tables';
import { TENANT } from './test-harness';

/**
 * Schema-driven test rows. Everything is read from the live database catalog, so every
 * column of every table (enums, arrays, JSON, decimals, dates, nullable) gets a sample value.
 * Shared by the push-per-family and snapshot/pull tests.
 */
export interface Col {
  name: string;
  data_type: string;
  udt_name: string;
  nullable: boolean;
  hasDefault: boolean;
  maxLen: number | null;
  prec: number | null;
  scale: number | null;
}
export interface Fk {
  child: string;
  col: string;
  parent: string;
  /** c = cascade, n = set null, r/a = restrict/no action */
  onDelete: string;
}


export let cols: Map<string, Col[]>;
export let fks: Fk[];
let enums: Map<string, string[]>;
let pgTypeElem: Map<string, string>;

export const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
export const q = (n: string) => `"${n}"`;

export async function introspect(db: Pool) {
  const c = await db.query(
    `SELECT table_name t, column_name n, data_type, udt_name, is_nullable = 'YES' nullable, column_default IS NOT NULL has_default,
            character_maximum_length max_len, numeric_precision prec, numeric_scale scale
       FROM information_schema.columns WHERE table_schema = 'public' AND is_generated = 'NEVER' ORDER BY table_name, ordinal_position`,
  );
  cols = new Map();
  for (const r of c.rows) {
    const list = cols.get(r.t) ?? [];
    list.push({ name: r.n, data_type: r.data_type, udt_name: r.udt_name, nullable: r.nullable, hasDefault: r.has_default, maxLen: r.max_len, prec: r.prec, scale: r.scale });
    cols.set(r.t, list);
  }
  const f = await db.query(
    `SELECT replace(c.conrelid::regclass::text, '"', '') child, a.attname col, replace(c.confrelid::regclass::text, '"', '') parent, c.confdeltype::text on_delete
       FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1`,
  );
  fks = f.rows.map((r) => ({ child: r.child, col: r.col, parent: r.parent, onDelete: r.on_delete }));
  const e = await db.query(`SELECT t.typname n, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) labels FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid GROUP BY t.typname`);
  enums = new Map(e.rows.map((r) => [r.n, r.labels]));
  const t = await db.query(`SELECT typname n, (SELECT typname FROM pg_type x WHERE x.oid = p.typelem) elem FROM pg_type p WHERE typcategory = 'A'`);
  pgTypeElem = new Map(t.rows.map((r) => [r.n, r.elem]));
}

export const isKey = (table: string, c: Col) => c.name === 'id' || c.name === 'tenantId' || fks.some((f) => f.child === table && f.col === c.name);

/** One sample value, as SQL, for a column. `v` flips between two distinct values. */
export function sample(table: string, c: Col, tag: string, v: 1 | 2): string {
  const uniq = `${c.name}-${table}-${tag}${v}`;
  switch (c.data_type) {
    case 'text':
    case 'character varying':
    case 'character': {
      const s = c.maxLen ? uniq.slice(-c.maxLen) : uniq;
      return lit(s);
    }
    case 'integer':
    case 'smallint':
    case 'bigint':
      return v === 1 ? '7' : '9';
    case 'numeric': {
      const scale = c.scale ?? 2;
      const intDigits = (c.prec ?? 12) - scale;
      const base = intDigits >= 2 ? (v === 1 ? 12.34 : 56.78) : intDigits === 1 ? (v === 1 ? 1.2 : 5.6) : 0.5;
      return base.toFixed(scale);
    }
    case 'double precision':
    case 'real':
      return v === 1 ? '12.34' : '56.78';
    case 'boolean':
      return v === 1 ? 'true' : 'false';
    case 'timestamp without time zone':
      return lit(`2026-01-0${v + 1} 03:04:05.678`);
    case 'timestamp with time zone':
      return lit(`2026-01-0${v + 1} 03:04:05.678+00`);
    case 'date':
      return lit(`2026-01-0${v + 1}`);
    case 'time without time zone':
      return lit('03:04:05');
    case 'json':
    case 'jsonb':
      return `${lit(JSON.stringify({ k: [1, 2.5, { n: null }], s: uniq, u: 'é"q\'' }))}::${c.data_type}`;
    case 'uuid':
      return `gen_random_uuid()`;
    case 'bytea':
      return `'\\x0102'::bytea`;
    case 'USER-DEFINED': {
      const labels = enums.get(c.udt_name);
      if (!labels) throw new Error(`unknown enum ${c.udt_name} on ${table}.${c.name}`);
      return `${lit(v === 1 ? labels[0] : labels[labels.length - 1])}::${q(c.udt_name)}`;
    }
    case 'ARRAY': {
      const elem = pgTypeElem.get(c.udt_name) ?? '';
      const labels = enums.get(elem);
      const items = labels ? [labels[0]] : /int|float|numeric/.test(elem) ? [v === 1 ? '1' : '2', '3'] : [`${uniq}-x`, `${uniq}-y`];
      return `${lit(`{${items.map((i) => `"${i}"`).join(',')}}`)}::${q(c.udt_name)}`;
    }
    default:
      throw new Error(`no sample for ${table}.${c.name}: ${c.data_type}/${c.udt_name}`);
  }
}

export const rowId = (table: string, tag: string) => `r${tag}_${table}`;

/** Where a foreign key should point: the same-tag row of the parent table when it is generated, else a seeded row. */
function fkTarget(table: string, c: Col, tag: string, generated: Set<string>): string {
  const fk = fks.find((f) => f.child === table && f.col === c.name)!;
  if (fk.parent === table) return rowId(table, tag); // self reference: points at itself
  if (fk.parent === 'Tenant') return TENANT;
  if (fk.parent === 'User') return 'u1';
  if (generated.has(fk.parent)) return rowId(fk.parent, tag);
  throw new Error(`${table}.${c.name} points at ${fk.parent}, which is neither generated nor seeded`);
}

export function insertSql(table: string, tag: 'A' | 'B', generated: Set<string>): string {
  const names: string[] = [];
  const values: string[] = [];
  for (const c of cols.get(table)!) {
    const required = !c.nullable && !c.hasDefault;
    if (tag === 'B' && !required && c.name !== 'tenantId' && c.name !== 'id') continue;
    names.push(q(c.name));
    if (c.name === 'id') values.push(lit(rowId(table, tag)));
    else if (c.name === 'tenantId') values.push(lit(TENANT));
    else if (fks.some((f) => f.child === table && f.col === c.name)) values.push(lit(fkTarget(table, c, tag, generated)));
    else values.push(sample(table, c, tag, 1));
  }
  return `INSERT INTO ${q(table)} (${names.join(',')}) VALUES (${values.join(',')})`;
}

/** The tables plus every pushed ancestor they need, parents first. */
export function closureOrder(members: string[]): string[] {
  const pushed = new Set<string>(PUSHED_TABLES);
  const needed = new Set<string>(members);
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of fks) if (needed.has(f.child) && f.parent !== f.child && pushed.has(f.parent) && !needed.has(f.parent)) (needed.add(f.parent), (grew = true));
  }
  const edges = fks.filter((f) => needed.has(f.child) && needed.has(f.parent) && f.child !== f.parent).map((f) => ({ child: f.child, parent: f.parent }));
  return dependencyOrder(edges, [...needed]);
}

