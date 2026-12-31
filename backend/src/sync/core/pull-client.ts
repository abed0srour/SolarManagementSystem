import type { Pool, PoolClient } from 'pg';
import { FeedExpiredError, ROWS_AT_ONCE } from './feed';
import { installNorm } from './normalize';
import { schemaFingerprint } from './schema-fingerprint';
import { foreignKeyEdges } from './snapshot';
import { getState, setState, STATE } from './sync-state';
import { dependencyOrder, PUSHED_TABLES, SNAPSHOT_TABLES } from './sync-tables';
import { FeedChange, PullTransport, refusal, RefusalCode, RowsRequestItem, RowsResponse, WireRow } from './types';

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
const pushed = new Set<string>(PUSHED_TABLES);

export type PullResult =
  | { status: 'OK'; pages: number; applied: number; deferred: number; resolved: number }
  | { status: 'NO_SNAPSHOT' }
  /** The website no longer keeps the changes this PC is missing: a fresh copy has to be loaded. */
  | { status: 'EXPIRED' }
  | { status: 'SCHEMA_MISMATCH'; cloud: string; client: string }
  | { status: 'REFUSED'; code: RefusalCode; error: string }
  | { status: 'OFFLINE'; error: string };

class Offline extends Error {}

/** The cloud's current rows, asked for in groups it will answer in full. */
export async function cloudRows(transport: Pick<PullTransport, 'rows'>, items: RowsRequestItem[]): Promise<RowsResponse> {
  const out: RowsResponse = {};
  for (const { table, ids } of items) {
    for (let at = 0; at < ids.length; at += ROWS_AT_ONCE) {
      const part = await transport.rows([{ table, ids: ids.slice(at, at + ROWS_AT_ONCE) }]);
      out[table] = { ...out[table], ...part[table] };
    }
  }
  return out;
}

/**
 * Desktop side of "what changed in the cloud".
 *
 * Position is kept in SyncState and moved in the SAME local transaction that applies a page, so a
 * crash replays at most the page it was in (applying a change twice is harmless: they are absolute
 * row states, applied in order).
 *
 * A change is applied only if the desktop has nothing of its own waiting for that row. Otherwise
 * applying the cloud's absolute value (a stock count, a balance) would overwrite the desktop's
 * unsent edit, or be wrong once that edit is pushed. Such a row is DEFERRED: remembered in
 * SyncPullDeferred, and once nothing is pending for it the CURRENT cloud row is fetched and applied
 * (not the stale feed entry, which ignores whatever the push has done to the row since).
 */
export class PullClient {
  private readonly columnCache = new Map<string, string[]>();

  constructor(
    private readonly local: Pool,
    private readonly transport: PullTransport,
    private readonly pageSize = 500,
  ) {}

  async deferredCount(): Promise<number> {
    return (await this.local.query(`SELECT count(*)::int AS n FROM "SyncPullDeferred"`)).rows[0].n;
  }

  async pull(): Promise<PullResult> {
    const state = await getState(this.local, [STATE.snapshotComplete]);
    if (state[STATE.snapshotComplete] !== 'true') return { status: 'NO_SNAPSHOT' };

    const fingerprint = await schemaFingerprint(this.local);
    let pages = 0;
    let applied = 0;
    let deferred = 0;
    try {
      const cloudFp = await this.net(() => this.transport.schema());
      if (cloudFp !== fingerprint) return { status: 'SCHEMA_MISMATCH', cloud: cloudFp, client: fingerprint };

      for (;;) {
        const pos = await getState(this.local, [STATE.pullCursor, STATE.pullUpper, STATE.pullLastSeq, STATE.snapshotLsn]);
        const cursor = pos[STATE.pullCursor];
        if (!cursor) throw new Error('the pull position is missing; load a snapshot first');
        const resp = await this.net(() =>
          this.transport.feed({
            cursor,
            snapshot: pos[STATE.snapshotLsn] ?? null,
            upper: pos[STATE.pullUpper] ?? null,
            afterSeq: pos[STATE.pullLastSeq] ?? null,
            limit: this.pageSize,
          }),
        );
        const r = await this.applyPage(resp.changes, resp.upper, resp.done);
        pages++;
        applied += r.applied;
        deferred += r.deferred;
        if (resp.done) break;
      }
      const resolved = await this.resolveDeferred();
      return { status: 'OK', pages, applied, deferred, resolved };
    } catch (err) {
      if (err instanceof FeedExpiredError) {
        // Nothing local is touched: the PC only stops counting as up to date, which offers the download again.
        await setState(this.local, { [STATE.snapshotComplete]: 'false', [STATE.snapshotError]: 'EXPIRED' });
        return { status: 'EXPIRED' };
      }
      const code = refusal(err);
      if (code) return { status: 'REFUSED', code, error: (err as Error).message };
      if (err instanceof Offline) return { status: 'OFFLINE', error: err.message };
      throw err;
    }
  }

  /** A transport failure means "no answer", never a reason to touch local data. */
  private async net<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof FeedExpiredError || refusal(err)) throw err; // an answer, not a failure to reach the cloud
      throw new Offline((err as Error).message);
    }
  }

  private async withConn<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.local.connect();
    try {
      await installNorm(c);
      return await fn(c);
    } finally {
      c.release();
    }
  }

  private async applyPage(changes: FeedChange[], upper: string, done: boolean) {
    return this.withConn(async (c) => {
      let applied = 0;
      let deferred = 0;
      await c.query('BEGIN');
      try {
        await c.query(`SELECT set_config('sync.applying', 'on', true)`);
        for (const ch of changes) {
          if (!(SNAPSHOT_TABLES as readonly string[]).includes(ch.table)) throw new Error(`the cloud sent a change for ${ch.table}, which is not synced`);
          const outcome = await this.applyOne(c, ch.table, ch.rowId, ch.op === 'DELETE' ? null : ch.row);
          if (outcome === 'APPLIED') applied++;
          else deferred++;
        }
        if (done) {
          await setState(c, { [STATE.pullCursor]: upper, [STATE.pullUpper]: null, [STATE.pullLastSeq]: null });
        } else {
          await setState(c, { [STATE.pullUpper]: upper, [STATE.pullLastSeq]: changes[changes.length - 1].seq });
        }
        await c.query('COMMIT');
        return { applied, deferred };
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    });
  }

  /** True when the desktop has its own unsent change for the row, or an earlier cloud change for it is still waiting. */
  private async blocked(c: PoolClient, table: string, rowId: string): Promise<boolean> {
    const r = await c.query(
      `SELECT (EXISTS (SELECT 1 FROM "SyncChange" WHERE "table" = $1 AND "rowId" = $2 AND "status" IN ('PENDING', 'PARKED'))
            OR EXISTS (SELECT 1 FROM "SyncPullDeferred" WHERE "table" = $1 AND "rowId" = $2)) AS b`,
      [table, rowId],
    );
    return r.rows[0].b;
  }

  private async defer(c: PoolClient, table: string, rowId: string, reason: string, error?: string) {
    await c.query(
      `INSERT INTO "SyncPullDeferred" ("table","rowId","reason","error") VALUES ($1,$2,$3,$4)
       ON CONFLICT ("table","rowId") DO UPDATE SET "reason" = EXCLUDED."reason", "error" = EXCLUDED."error"`,
      [table, rowId, reason, error ?? null],
    );
  }

  /** Apply one cloud row state (null = the row was deleted) unless the row is spoken for. Never throws on a row-level problem. */
  private async applyOne(c: PoolClient, table: string, rowId: string, row: WireRow | null): Promise<'APPLIED' | 'DEFERRED'> {
    const T = q(table);
    if (pushed.has(table)) {
      // Lock the row first: a local writer that is mid-edit finishes (and logs its change) before we look.
      await c.query(`SELECT 1 FROM ${T} WHERE "id" = $1 FOR UPDATE`, [rowId]);
      if (await this.blocked(c, table, rowId)) {
        await this.defer(c, table, rowId, 'LOCAL_CHANGE_PENDING');
        return 'DEFERRED';
      }
    }
    await c.query('SAVEPOINT pull_row');
    try {
      if (row === null) {
        await c.query(`DELETE FROM ${T} WHERE "id" = $1`, [rowId]);
      } else {
        const cols = await this.columns(c, table);
        const sets = cols.filter((n) => n !== 'id').map((n) => `${q(n)} = EXCLUDED.${q(n)}`);
        await c.query(
          `INSERT INTO ${T} SELECT (jsonb_populate_record(null::${T}, pg_temp.sync_decode($1::jsonb, $2))).* ON CONFLICT ("id") DO UPDATE SET ${sets.join(', ')}`,
          [JSON.stringify(row), T],
        );
      }
      await c.query('RELEASE SAVEPOINT pull_row');
      return 'APPLIED';
    } catch (err) {
      // A database rule refused it (unique key, a local child still pointing at it). Keep the row for the next try.
      await c.query('ROLLBACK TO SAVEPOINT pull_row');
      await c.query('RELEASE SAVEPOINT pull_row');
      await this.defer(c, table, rowId, 'APPLY_ERROR', (err as Error).message);
      return 'DEFERRED';
    }
  }

  private async columns(c: PoolClient, table: string): Promise<string[]> {
    let cols = this.columnCache.get(table);
    if (!cols) {
      const r = await c.query(
        `SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = '' ORDER BY attnum`,
        [q(table)],
      );
      cols = r.rows.map((x) => x.attname as string);
      this.columnCache.set(table, cols);
    }
    return cols;
  }

  /**
   * Rows that were held back: once the desktop has nothing pending for one, take the cloud's CURRENT row
   * (which already includes whatever the desktop's push did) and apply that.
   */
  async resolveDeferred(): Promise<number> {
    const ready = await this.local.query(
      `SELECT d."table", d."rowId" FROM "SyncPullDeferred" d
        WHERE NOT EXISTS (SELECT 1 FROM "SyncChange" s WHERE s."table" = d."table" AND s."rowId" = d."rowId" AND s."status" IN ('PENDING', 'PARKED'))
        ORDER BY d."since"`,
    );
    return this.applyCurrent(ready.rows.map((r) => ({ table: r.table as string, rowId: r.rowId as string })));
  }

  /**
   * Make the local copy of these rows equal to the cloud's CURRENT rows (a row the cloud no longer has is
   * deleted locally). Used for deferred rows and for "Keep cloud" on a conflict. A row that still has its
   * own pending change, or that the database refuses, stays deferred instead of being forced.
   */
  async applyCurrent(items: Array<{ table: string; rowId: string }>): Promise<number> {
    if (items.length === 0) return 0;
    for (const i of items) if (!(SNAPSHOT_TABLES as readonly string[]).includes(i.table)) throw new Error(`${i.table} is not a synced table`);
    const byTable = new Map<string, string[]>();
    for (const r of items) byTable.set(r.table, [...(byTable.get(r.table) ?? []), r.rowId]);
    const current = await this.net(() => cloudRows(this.transport, [...byTable].map(([table, ids]) => ({ table, ids }))));

    // Parents before children for rows that exist; children before parents for deletions.
    const order = dependencyOrder(await foreignKeyEdges(this.local), SNAPSHOT_TABLES);
    const work: Array<{ table: string; rowId: string; row: WireRow | null }> = [];
    for (const [table, ids] of byTable) for (const id of ids) work.push({ table, rowId: id, row: current[table]?.[id] ?? null });
    const rank = (t: string) => order.indexOf(t);
    work.sort((a, b) => (a.row && !b.row ? -1 : !a.row && b.row ? 1 : a.row ? rank(a.table) - rank(b.table) : rank(b.table) - rank(a.table)));

    let resolved = 0;
    for (const w of work) {
      const ok = await this.withConn(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT set_config('sync.applying', 'on', true)`);
          // The deferral is what blocks a fresh apply; lift it for this row, then re-check for a local change.
          await c.query(`DELETE FROM "SyncPullDeferred" WHERE "table" = $1 AND "rowId" = $2`, [w.table, w.rowId]);
          const outcome = await this.applyOne(c, w.table, w.rowId, w.row);
          await c.query('COMMIT');
          return outcome === 'APPLIED';
        } catch (err) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      });
      if (ok) resolved++;
    }
    return resolved;
  }
}
