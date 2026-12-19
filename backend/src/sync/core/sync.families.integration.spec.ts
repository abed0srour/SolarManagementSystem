import type { Pool } from 'pg';
import { applyBatch, appliedBatchIds } from './apply';
import { schemaFingerprint } from './schema-fingerprint';
import { SyncClient } from './sync-client';
import { dependencyOrder, PUSHED_TABLES } from './sync-tables';
import { pgAvailable, TENANT, TestCluster } from './test-harness';

/**
 * Push test per table family. Rows are generated from the live schema, so every
 * column of every pushed table is exercised: enums, arrays, JSON, decimals,
 * dates, booleans and nullable columns.
 *
 * Per family, on the desktop: insert a fully populated row (A) and a minimal row
 * (B, every nullable column NULL); push; update A to new values and B from NULL
 * to values; push; set A's nullable columns back to NULL; push; delete; push.
 * After each push every pushed table must be identical on both sides.
 */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(240_000);

const FAMILIES: Record<string, string[]> = {
  catalog: ['Category', 'SubCategory', 'Product', 'AttributeDefinition', 'ProductAttribute', 'CompatibilityLink', 'PriceHistory', 'ProductUnit', 'ProductUnitEvent'],
  inventory: ['Warehouse', 'StockLevel', 'StockMovement'],
  purchasing: ['Supplier', 'SupplierProduct', 'PurchaseOrder', 'PurchaseOrderItem', 'GoodsReceipt', 'SupplierReturn'],
  sales: ['Client', 'ClientAddress', 'Quotation', 'QuotationItem', 'SalesOrder', 'SalesOrderItem', 'Refund', 'ReturnItem'],
  finance: ['Invoice', 'InvoiceItem', 'Payment', 'PaymentSchedule', 'Expense'],
  operations: ['Installation', 'EnergyReading', 'ServiceJob', 'WarrantyClaim', 'MaintenanceContract'],
  workers: ['Worker', 'AttendanceEntry'],
  system: ['Attachment', 'AuditLog', 'Setting'],
};

interface Col {
  name: string;
  data_type: string;
  udt_name: string;
  nullable: boolean;
  hasDefault: boolean;
  maxLen: number | null;
  prec: number | null;
  scale: number | null;
}
interface Fk {
  child: string;
  col: string;
  parent: string;
  /** c = cascade, n = set null, r/a = restrict/no action */
  onDelete: string;
}

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;
let cols: Map<string, Col[]>;
let fks: Fk[];
let enums: Map<string, string[]>;
let pgTypeElem: Map<string, string>;

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const q = (n: string) => `"${n}"`;

async function introspect(db: Pool) {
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

const isKey = (table: string, c: Col) => c.name === 'id' || c.name === 'tenantId' || fks.some((f) => f.child === table && f.col === c.name);

/** One sample value, as SQL, for a column. `v` flips between two distinct values. */
function sample(table: string, c: Col, tag: string, v: 1 | 2): string {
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

const rowId = (table: string, tag: string) => `r${tag}_${table}`;

/** Where a foreign key should point: the same-tag row of the parent table when it is generated, else a seeded row. */
function fkTarget(table: string, c: Col, tag: string, generated: Set<string>): string {
  const fk = fks.find((f) => f.child === table && f.col === c.name)!;
  if (fk.parent === table) return rowId(table, tag); // self reference: points at itself
  if (fk.parent === 'Tenant') return TENANT;
  if (fk.parent === 'User') return 'u1';
  if (generated.has(fk.parent)) return rowId(fk.parent, tag);
  throw new Error(`${table}.${c.name} points at ${fk.parent}, which is neither generated nor seeded`);
}

function insertSql(table: string, tag: 'A' | 'B', generated: Set<string>): string {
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
function closureOrder(members: string[]): string[] {
  const pushed = new Set<string>(PUSHED_TABLES);
  const needed = new Set<string>(members);
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of fks) if (needed.has(f.child) && f.parent !== f.child && pushed.has(f.parent) && !needed.has(f.parent)) (needed.add(f.parent), (grew = true));
  }
  const edges = fks.filter((f) => needed.has(f.child) && needed.has(f.parent) && f.child !== f.parent).map((f) => ({ child: f.child, parent: f.parent }));
  return dependencyOrder(edges, [...needed]);
}

const pushOnce = async (deviceId: string) => {
  const direct = {
    schema: () => schemaFingerprint(cloud),
    applied: (ids: string[]) => appliedBatchIds(cloud, TENANT, ids),
    push: (b: Parameters<typeof applyBatch>[2]) => applyBatch(cloud, TENANT, b),
  };
  return new SyncClient(local, direct, deviceId).run();
};

async function expectIdentical(label: string) {
  for (const t of PUSHED_TABLES) {
    const sql = `SELECT to_jsonb(t)::text AS r FROM ${q(t)} t ORDER BY "id"`;
    const [a, b] = await Promise.all([local.query(sql), cloud.query(sql)]);
    expect({ step: label, table: t, rows: b.rows.map((x) => x.r) }).toEqual({ step: label, table: t, rows: a.rows.map((x) => x.r) });
  }
}

async function step(label: string, statements: string[]) {
  for (const s of statements) {
    try {
      await local.query(s);
    } catch (e) {
      throw new Error(`[${label}] ${s.slice(0, 1500)} -> ${(e as Error).message}`);
    }
  }
  const res = await pushOnce('devF');
  if (res.status !== 'OK' && res.status !== 'NOTHING') {
    const log = await local.query(`SELECT "seq", "txid", "table", "op", "rowId", "status" FROM "SyncChange" WHERE "status" <> 'SENT' ORDER BY "seq" LIMIT 40`);
    throw new Error(`[${label}] push gave ${JSON.stringify(res)}\n${log.rows.map((r) => [r.seq, r.txid, r.table, r.op, r.rowId, r.status].join(' ')).join('\n')}`);
  }
  await expectIdentical(label);
}

d('offline sync, one push test per table family', () => {
  beforeAll(async () => {
    await cluster.start();
    const p = await cluster.pair();
    await introspect(p.local);
    await p.cloud.end();
    await p.local.end();
  }, 240_000);
  afterAll(async () => {
    await cluster.stop();
  });
  beforeEach(async () => {
    const p = await cluster.pair();
    cloud = p.cloud;
    local = p.local;
    cloud.on('error', () => undefined);
    local.on('error', () => undefined);
  });
  afterEach(async () => {
    await cloud.end();
    await local.end();
  });

  it('assigns every pushed table to exactly one family', () => {
    const all = Object.values(FAMILIES).flat().sort();
    expect(all).toEqual([...PUSHED_TABLES].sort());
  });

  it('a parent delete that cascades or nulls its children reaches the cloud without a false conflict (every such foreign key)', async () => {
    const pushed = new Set<string>(PUSHED_TABLES);
    const pairs = fks.filter((f) => pushed.has(f.child) && pushed.has(f.parent) && f.child !== f.parent && (f.onDelete === 'c' || f.onDelete === 'n'));
    expect(pairs.length).toBeGreaterThan(0);
    const failures: string[] = [];
    const skipped: string[] = [];
    for (const fk of pairs) {
      if (process.env.SYNC_FK_ONLY && !`${fk.child}.${fk.col}`.includes(process.env.SYNC_FK_ONLY)) continue;
      // Fresh databases per foreign key, so one failure cannot hide the next.
      const p = await cluster.pair();
      p.cloud.on('error', () => undefined);
      p.local.on('error', () => undefined);
      await cloud.end();
      await local.end();
      cloud = p.cloud;
      local = p.local;
      try {
        const order = closureOrder([fk.child]);
        const generated = new Set(order);
        await step('seed', order.map((t) => insertSql(t, 'A', generated)));
        await step('delete parent', [`DELETE FROM ${q(fk.parent)} WHERE "id" = ${lit(rowId(fk.parent, 'A'))}`]);
        const left = await local.query(`SELECT count(*) n FROM ${q(fk.child)} WHERE "id" = ${lit(rowId(fk.child, 'A'))}`);
        // sanity: the cascade really did something on the desktop (child gone, or its column nulled)
        expect(fk.onDelete === 'c' ? Number(left.rows[0].n) === 0 : Number(left.rows[0].n) === 1).toBe(true);
      } catch (e) {
        if (process.env.SYNC_FK_ONLY) console.log(JSON.stringify((await cloud.query('SELECT * FROM "SyncConflict"')).rows, null, 1).slice(0, 3000));
        // A parent that other, restrictive foreign keys still point at cannot be deleted locally either: not a sync case.
        if (/violates foreign key constraint/.test((e as Error).message) && (e as Error).message.startsWith('[delete parent]')) {
          skipped.push(`${fk.child}.${fk.col}`);
          continue;
        }
        failures.push(`${fk.child}.${fk.col} -> ${fk.parent} (${fk.onDelete}): ${(e as Error).message.split('\n')[0]}`);
      }
    }
    expect(failures).toEqual([]);
    // Report, not assert, how many scenarios the local database itself refused to build.
    console.log(`cascade scenarios run: ${pairs.length - skipped.length}, not constructible (local RESTRICT): ${skipped.length}`);
    expect(pairs.length - skipped.length).toBeGreaterThan(3);
  });

  it('JSON columns arrive exactly: scalars, arrays, null, nested decimals and numbers beyond 53 bits', async () => {
    const values: Array<[string, string]> = [
      ['num', '5'],
      ['dec', '12.50'],
      ['str', '"hello"'],
      ['bool', 'true'],
      ['arr', '[1, 2.50, "x", null, {"k": 3.10}]'],
      ['obj', '{"price": 12.50, "qty": 3, "nested": {"big": 12345678901234567890, "tiny": 0.000000000000000000123}}'],
    ];
    // (A JSON null in a NOT NULL column is the one value a row-as-JSON cannot carry: it reads back as SQL NULL. The app never stores one.)
    const sql = values.map(([k, v]) => `INSERT INTO "Setting" ("id","key","value","tenantId") VALUES ('set_${k}', 'k.${k}', '${v.replace(/'/g, "''")}'::jsonb, '${TENANT}')`);
    await step('insert json settings', sql);
    await step('update json settings', values.map(([k]) => `UPDATE "Setting" SET "value" = '{"changed": 1.0}'::jsonb WHERE "id" = 'set_${k}'`));
  });

  it('device-local settings (desktop.*, backup.*) are never logged or pushed', async () => {
    await local.query(`INSERT INTO "Setting" ("id","key","value","tenantId") VALUES ('s_dev','desktop.window','{"w":1}','${TENANT}'), ('s_bak','backup.schedule','{"on":true}','${TENANT}'), ('s_co','company','{"name":"X"}','${TENANT}')`);
    await local.query(`UPDATE "Setting" SET "value" = '{"w":2}' WHERE "id" = 's_dev'`);
    await local.query(`DELETE FROM "Setting" WHERE "id" = 's_bak'`);
    const logged = (await local.query(`SELECT "rowId" FROM "SyncChange" ORDER BY "seq"`)).rows.map((r) => r.rowId);
    expect(logged).toEqual(['s_co']);
    expect((await pushOnce('devF')).status).toBe('OK');
    expect((await cloud.query(`SELECT "key" FROM "Setting" ORDER BY "key"`)).rows.map((r) => r.key)).toEqual(['company']);

    // Defence in depth: a hand-made batch carrying one is refused by the cloud too.
    const row = { id: 's_forged', key: 'desktop.forged', value: {}, tenantId: TENANT };
    const forged = await applyBatch(cloud, TENANT, {
      id: 'forged:1',
      deviceId: 'forged',
      schemaFingerprint: await schemaFingerprint(cloud),
      changes: [{ seq: 1, table: 'Setting', op: 'INSERT', rowId: 's_forged', tenantId: TENANT, oldRow: null, newRow: row }],
    });
    expect(forged.status).not.toBe('APPLIED');
    expect(Number((await cloud.query(`SELECT count(*) n FROM "Setting" WHERE "key" = 'desktop.forged'`)).rows[0].n)).toBe(0);
  });

  for (const [family, members] of Object.entries(FAMILIES)) {
    it(`${family}: inserts, updates, NULL transitions and deletes reach the cloud identically`, async () => {
      const order = closureOrder(members);
      const generated = new Set(order);

      await step('insert A and B', order.flatMap((t) => [insertSql(t, 'A', generated), insertSql(t, 'B', generated)]));

      // Update only the family's own tables; ancestors stay as inserted.
      const updatable = order.filter((t) => members.includes(t));
      const updates: string[] = [];
      for (const t of updatable) {
        const free = cols.get(t)!.filter((c) => !isKey(t, c));
        if (free.length === 0) continue;
        updates.push(`UPDATE ${q(t)} SET ${free.map((c) => `${q(c.name)} = ${sample(t, c, 'A', 2)}`).join(', ')} WHERE "id" = ${lit(rowId(t, 'A'))}`);
        const fill = free.filter((c) => c.nullable);
        if (fill.length) updates.push(`UPDATE ${q(t)} SET ${fill.map((c) => `${q(c.name)} = ${sample(t, c, 'B', 1)}`).join(', ')} WHERE "id" = ${lit(rowId(t, 'B'))}`);
      }
      await step('update A, fill B', updates);

      const nulls: string[] = [];
      for (const t of updatable) {
        const nullable = cols.get(t)!.filter((c) => !isKey(t, c) && c.nullable);
        if (nullable.length) nulls.push(`UPDATE ${q(t)} SET ${nullable.map((c) => `${q(c.name)} = NULL`).join(', ')} WHERE "id" = ${lit(rowId(t, 'A'))}`);
      }
      await step('A back to NULL', nulls);

      const deletes = [...order].reverse().flatMap((t) => [`DELETE FROM ${q(t)} WHERE "id" IN (${lit(rowId(t, 'A'))}, ${lit(rowId(t, 'B'))})`]);
      await step('delete', deletes);
      // Nothing left behind in the log either.
      expect(Number((await local.query(`SELECT count(*) n FROM "SyncChange" WHERE "status" <> 'SENT'`)).rows[0].n)).toBe(0);
    });
  }
});
