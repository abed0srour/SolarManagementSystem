import type { Pool } from 'pg';
import { installNorm } from './normalize';
import { PullClient, cloudRows } from './pull-client';
import { Op, PullTransport, WireRow } from './types';

/**
 * Conflicts are batches the cloud refused. The desktop keeps them as PARKED rows in its own change log, so
 * this works with no cloud table. A batch is applied all-or-nothing, so it is one conflict, however many
 * rows it touched; the change the cloud actually refused is the one that carries the error text.
 *
 * Two safe ways out, and neither one writes over cloud data:
 *   keepCloud - throw the desktop's edit away and take the cloud's current rows instead;
 *   retry     - put the batch back in the queue (after the cause was fixed) so the next sync sends it again.
 */

export type ConflictKind = 'CONFLICT' | 'INVARIANT' | 'CASCADE_LOSS' | 'DB_ERROR' | 'OTHER';

export interface FieldDiff {
  column: string;
  /** The row as the desktop last knew it from the cloud, before its own edit. */
  base: unknown;
  /** The desktop's edit. */
  mine: unknown;
  /** The cloud right now. */
  cloud: unknown;
  changedByMe: boolean;
  changedInCloud: boolean;
}

export interface ConflictChange {
  seq: number;
  table: string;
  op: Op;
  rowId: string;
  /** True for the change the cloud refused. */
  refused: boolean;
  /** Absent when the cloud could not be reached. */
  cloudRow?: WireRow | null;
  fields: FieldDiff[];
}

export interface ConflictItem {
  /** First change number of the batch. */
  id: string;
  kind: ConflictKind;
  /** The cloud's exact code, e.g. CLOUD_CHANGED. */
  code: string;
  /** The cloud's own words. */
  reason: string;
  since: string;
  /** False when the cloud could not be reached: the cloud side of the diff is unknown. */
  cloudChecked: boolean;
  changes: ConflictChange[];
  /** Later unsent work that uses a record this group added. "Keep cloud" has to discard it too. */
  later: { changes: number; tables: string[] };
}

interface Unsent {
  seq: number;
  table: string;
  rowId: string;
}

export type ConflictAction =
  | { status: 'OK'; discarded?: number; requeued?: number; applied?: number; deferred?: number }
  | { status: 'NOT_FOUND' }
  /** Later work depends on this group: nothing was done, because discarding it was not agreed to. */
  | { status: 'HAS_LATER'; changes: number };

/** The exact words the cloud starts its refusal with (see Refusal in apply.ts). */
export function conflictCode(error: string | null | undefined): string {
  return (error ?? '').match(/^([A-Z_]+)/)?.[1] ?? 'UNKNOWN';
}

/**
 * What the screen groups by:
 *  CONFLICT     the cloud row is not what the desktop started from (changed, deleted, or already exists);
 *  INVARIANT    the result would break a business rule (e.g. negative stock);
 *  CASCADE_LOSS a delete would remove rows created online;
 *  DB_ERROR     the database refused it (unique key, foreign key, ...);
 *  OTHER        not allowed for this store or table.
 */
export function conflictKind(error: string | null | undefined): ConflictKind {
  switch (conflictCode(error)) {
    case 'CLOUD_CHANGED':
    case 'ROW_MISSING':
    case 'ROW_EXISTS':
    case 'CASCADE_MISMATCH':
      return 'CONFLICT';
    case 'INVARIANT':
      return 'INVARIANT';
    case 'CASCADE_LOSS':
      return 'CASCADE_LOSS';
    case 'DB_ERROR':
      return 'DB_ERROR';
    default:
      return 'OTHER';
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Pure: which columns differ, and who changed them. Values are all in the wire format, so they compare exactly. */
export function diffRow(base: WireRow | null, mine: WireRow | null, cloud: WireRow | null | undefined): FieldDiff[] {
  const columns = new Set<string>([...Object.keys(base ?? {}), ...Object.keys(mine ?? {}), ...Object.keys(cloud ?? {})]);
  const out: FieldDiff[] = [];
  for (const column of [...columns].sort()) {
    const b = base?.[column];
    const m = mine?.[column];
    const c = cloud?.[column];
    const changedByMe = !same(m, b);
    const changedInCloud = cloud !== undefined && !same(c, b);
    const differs = cloud !== undefined && !same(m, c);
    if (changedByMe || changedInCloud || differs) out.push({ column, base: b ?? null, mine: m ?? null, cloud: cloud === undefined ? undefined : (c ?? null), changedByMe, changedInCloud });
  }
  return out;
}

export class ConflictService {
  constructor(
    private readonly local: Pool,
    private readonly transport: PullTransport,
  ) {}

  async count(): Promise<number> {
    return (await this.local.query(`SELECT count(DISTINCT "txid")::int AS n FROM "SyncChange" WHERE "status" = 'PARKED'`)).rows[0].n;
  }

  async list(): Promise<ConflictItem[]> {
    const conn = await this.local.connect();
    let rows;
    try {
      await installNorm(conn);
      rows = (
        await conn.query(
          `SELECT "seq"::text AS seq, "txid"::text AS txid, "table", "op", "rowId", "error", "createdAt",
                  pg_temp.sync_encode("oldRow", quote_ident("table")) AS "oldRow",
                  pg_temp.sync_encode("newRow", quote_ident("table")) AS "newRow"
             FROM "SyncChange" WHERE "status" = 'PARKED' ORDER BY "SyncChange"."seq"`,
        )
      ).rows;
    } finally {
      conn.release();
    }
    if (rows.length === 0) return [];

    // What the cloud holds for every touched row, in one call. If it cannot be reached we still list the conflicts.
    const wanted = new Map<string, Set<string>>();
    for (const r of rows) (wanted.get(r.table) ?? wanted.set(r.table, new Set()).get(r.table)!).add(r.rowId);
    let cloud: Record<string, Record<string, WireRow>> | undefined;
    try {
      cloud = await cloudRows(this.transport, [...wanted].map(([table, ids]) => ({ table, ids: [...ids] })));
    } catch {
      cloud = undefined;
    }

    const byTx = new Map<string, ConflictItem>();
    for (const r of rows) {
      let item = byTx.get(r.txid);
      if (!item) {
        item = { id: r.seq, kind: 'OTHER', code: 'UNKNOWN', reason: '', since: new Date(r.createdAt).toISOString(), cloudChecked: cloud !== undefined, changes: [], later: { changes: 0, tables: [] } };
        byTx.set(r.txid, item);
      }
      const cloudRow = cloud === undefined ? undefined : (cloud[r.table]?.[r.rowId] ?? null);
      const refused = r.error != null;
      if (refused) {
        item.reason = r.error;
        item.kind = conflictKind(r.error);
        item.code = conflictCode(r.error);
      }
      item.changes.push({
        seq: Number(r.seq),
        table: r.table,
        op: r.op,
        rowId: r.rowId,
        refused,
        cloudRow,
        fields: diffRow(r.oldRow, r.newRow, cloudRow),
      });
    }
    for (const item of byTx.values()) {
      const later = await this.dependents(item.id);
      item.later = { changes: later.length, tables: [...new Set(later.map((c) => c.table))] };
    }
    return [...byTx.values()];
  }

  /**
   * Unsent groups made after this one that use a record it added (a sale to a customer it created, say),
   * and in turn those that use what they added. Without the record they cannot be applied, and removing
   * it would take their local rows with it. Only added records count: a later change to one that already
   * existed stands on its own, and is checked against the cloud when it is sent.
   */
  private async dependents(id: string): Promise<Unsent[]> {
    const r = await this.local.query(
      `SELECT "seq"::int AS seq, "txid"::text AS txid, "table", "op", "rowId", "status",
              COALESCE("oldRow"::text, '') || COALESCE("newRow"::text, '') AS body
         FROM "SyncChange"
        WHERE "status" IN ('PENDING', 'PARKED') AND "seq" >= $1::bigint ORDER BY "SyncChange"."seq"`,
      [id],
    );
    const groups = new Map<string, typeof r.rows>();
    for (const row of r.rows) groups.set(row.txid, [...(groups.get(row.txid) ?? []), row]);
    const [first, ...rest] = [...groups.values()];
    const added = new Set<string>();
    const remember = (rows: typeof r.rows) => rows.filter((c) => c.op === 'INSERT').forEach((c) => added.add(c.rowId));
    remember(first ?? []);
    const out: Unsent[] = [];
    for (const rows of rest) {
      if (added.size === 0) break;
      const uses = rows.some((c) => added.has(c.rowId) || [...added].some((a) => c.body.includes(`"${a}"`) || c.body.includes(`\\"${a}\\"`)));
      if (!uses) continue;
      out.push(...rows.map((c) => ({ seq: c.seq, table: c.table, rowId: c.rowId })));
      remember(rows);
    }
    return out;
  }

  /** The seq numbers of one parked batch, or null if there is no such batch. */
  private async batch(id: string): Promise<Unsent[] | null> {
    if (!/^\d+$/.test(id)) return null;
    const r = await this.local.query(
      `SELECT "seq"::int AS seq, "table", "rowId" FROM "SyncChange"
        WHERE "status" = 'PARKED' AND "txid" = (SELECT "txid" FROM "SyncChange" WHERE "seq" = $1::bigint AND "status" = 'PARKED')
        ORDER BY "seq"`,
      [id],
    );
    return r.rows.length ? r.rows : null;
  }

  /**
   * Drop the desktop's edit and take the cloud's current rows. The cloud is asked first, so with no
   * connection nothing changes. The rows are then listed as deferred in the SAME transaction that removes
   * the parked changes, so a crash (or a cloud that goes away) at any point still ends with the cloud's
   * rows being applied by the next pull; the discarded edit is never left half there.
   */
  async keepCloud(id: string, withLater = false): Promise<ConflictAction | { status: 'OFFLINE'; error: string }> {
    const own = await this.batch(id);
    if (!own) return { status: 'NOT_FOUND' };
    const later = await this.dependents(id);
    if (later.length && !withLater) return { status: 'HAS_LATER', changes: later.length };
    const changes = [...own, ...later];

    const items = [...new Map(changes.map((c) => [`${c.table}\u0000${c.rowId}`, { table: c.table, rowId: c.rowId }])).values()];
    try {
      await this.transport.rows(items.map((i) => ({ table: i.table, ids: [i.rowId] })));
    } catch (e) {
      return { status: 'OFFLINE', error: (e as Error).message };
    }

    const c = await this.local.connect();
    try {
      await c.query('BEGIN');
      for (const i of items) {
        await c.query(
          `INSERT INTO "SyncPullDeferred" ("table","rowId","reason") VALUES ($1,$2,'KEEP_CLOUD')
           ON CONFLICT ("table","rowId") DO UPDATE SET "reason" = 'KEEP_CLOUD', "error" = NULL`,
          [i.table, i.rowId],
        );
      }
      await c.query(`DELETE FROM "SyncChange" WHERE "seq" = ANY($1::bigint[]) AND "status" IN ('PENDING', 'PARKED')`, [changes.map((x) => x.seq)]);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }

    try {
      const puller = new PullClient(this.local, this.transport);
      const applied = await puller.applyCurrent(items);
      return { status: 'OK', discarded: changes.length, applied, deferred: items.length - applied };
    } catch {
      // The rows are already listed as deferred; the next sync cycle applies them.
      return { status: 'OK', discarded: changes.length, applied: 0, deferred: items.length };
    }
  }

  /** Put the batch back in the queue exactly as it was logged. The next sync sends it again. */
  async retry(id: string): Promise<ConflictAction> {
    const changes = await this.batch(id);
    if (!changes) return { status: 'NOT_FOUND' };
    const r = await this.local.query(`UPDATE "SyncChange" SET "status" = 'PENDING', "error" = NULL WHERE "seq" = ANY($1::bigint[]) AND "status" = 'PARKED'`, [
      changes.map((x) => x.seq),
    ]);
    return { status: 'OK', requeued: r.rowCount ?? 0 };
  }
}
