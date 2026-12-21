import type { Pool, PoolClient } from 'pg';
import { installNorm } from './normalize';
import { schemaFingerprint } from './schema-fingerprint';
import { chunkSum, digestSql, SnapshotRecord } from './snapshot';
import { getState, setState, STATE } from './sync-state';
import { SNAPSHOT_TABLES } from './sync-tables';
import { PullTransport } from './types';

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

export type BootstrapResult =
  | { status: 'OK'; tables: number; rows: number; attempts: number }
  /** Local changes the cloud has not accepted: loading a snapshot would erase them. Nothing was touched. */
  | { status: 'UNSENT_CHANGES'; unsent: number }
  | { status: 'SCHEMA_MISMATCH'; cloud: string; client: string }
  | { status: 'OFFLINE'; error: string }
  | { status: 'FAILED'; error: string; attempts: number };

/**
 * Desktop side of the initial copy.
 *
 * Safety rules:
 *  - never starts while the desktop holds changes the cloud has not accepted (they would be wiped);
 *  - `snapshot.complete` is 'false' from the moment the old data is wiped until EVERY table has been
 *    loaded and has the same row count and content hash as the cloud's, and no foreign key is dangling;
 *  - any failure (dropped stream, bad checksum, chunk out of order, mismatch) wipes what was loaded and
 *    starts again from a fresh download; after the last attempt the desktop stays empty and incomplete,
 *    never half-filled and marked complete;
 *  - rows are written with change capture off, so loading is never mistaken for local edits.
 */
export class SnapshotLoader {
  constructor(
    private readonly local: Pool,
    private readonly transport: PullTransport,
  ) {}

  async bootstrap(attempts = 2): Promise<BootstrapResult> {
    const unsent = await this.local.query(`SELECT count(*)::int AS n FROM "SyncChange" WHERE "status" <> 'SENT'`);
    if (unsent.rows[0].n > 0) return { status: 'UNSENT_CHANGES', unsent: unsent.rows[0].n };

    const fingerprint = await schemaFingerprint(this.local);
    try {
      const cloudFp = await this.transport.schema();
      if (cloudFp !== fingerprint) return { status: 'SCHEMA_MISMATCH', cloud: cloudFp, client: fingerprint };
    } catch (err) {
      return { status: 'OFFLINE', error: (err as Error).message }; // nothing wiped yet
    }

    let lastError = '';
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await setState(this.local, { [STATE.snapshotComplete]: 'false', [STATE.snapshotState]: 'LOADING', [STATE.snapshotError]: null });
      try {
        const loaded = await this.loadOnce(fingerprint);
        return { status: 'OK', ...loaded, attempts: attempt };
      } catch (err) {
        lastError = (err as Error).message;
        await this.wipe(); // never leave a half-loaded copy behind
        await setState(this.local, { [STATE.snapshotComplete]: 'false', [STATE.snapshotState]: 'FAILED', [STATE.snapshotError]: lastError });
      }
    }
    return { status: 'FAILED', error: lastError, attempts };
  }

  /** Empty every synced table and the sync bookkeeping that described them. */
  private async wipe() {
    const conn = await this.local.connect();
    try {
      await conn.query('BEGIN');
      await conn.query(`SELECT set_config('sync.applying', 'on', true)`);
      // CASCADE also empties local-only tables that point at synced rows (sessions, notifications): the copy replaces them.
      await conn.query(`TRUNCATE ${SNAPSHOT_TABLES.map(q).join(', ')} CASCADE`);
      await conn.query(`DELETE FROM "SyncChange"`); // only SENT history can be here
      await conn.query(`DELETE FROM "SyncPullDeferred"`);
      await setState(conn, { [STATE.snapshotLsn]: null, [STATE.snapshotTenant]: null, [STATE.pullCursor]: null, [STATE.pullUpper]: null, [STATE.pullLastSeq]: null });
      await conn.query('COMMIT');
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      conn.release();
    }
  }

  private async loadOnce(localFingerprint: string): Promise<{ tables: number; rows: number }> {
    await this.wipe();
    const conn = await this.local.connect();
    // Foreign keys are enforced at the end (every one is checked below), not row by row: a table can point at
    // itself or at a table that arrives later. Needs a superuser; without one rows go in parents-first with the keys on.
    let relaxed = false;
    try {
      await installNorm(conn);
      await conn.query(`SET TIME ZONE 'UTC'`);
      relaxed = await conn.query(`SET session_replication_role = replica`).then(
        () => true,
        () => false,
      );

      let begin: Extract<SnapshotRecord, { t: 'begin' }> | null = null;
      let expectedChunk = 1;
      const expectedTables = new Map<string, number>(); // table -> rows loaded
      const closed = new Set<string>();
      let order: string[] = [];
      let ended = false;
      let totalRows = 0;

      for await (const raw of this.transport.snapshot()) {
        if (!raw.trim()) continue;
        if (ended) throw new Error('data after the end of the snapshot');
        const rec = JSON.parse(raw) as SnapshotRecord;

        if (rec.t === 'begin') {
          if (begin) throw new Error('a second begin record');
          if (rec.fingerprint !== localFingerprint) throw new Error('the cloud schema changed while the snapshot was being taken');
          begin = rec;
          order = rec.tables;
          const missing = SNAPSHOT_TABLES.filter((t) => !rec.tables.includes(t));
          if (missing.length > 0) throw new Error(`the snapshot does not list: ${missing.join(', ')}`);
          continue;
        }
        if (!begin) throw new Error('the snapshot did not start with a begin record');

        if (rec.t === 'chunk') {
          if (rec.n !== expectedChunk) throw new Error(`chunk ${rec.n} arrived where ${expectedChunk} was expected`);
          expectedChunk++;
          if (!(SNAPSHOT_TABLES as readonly string[]).includes(rec.table)) throw new Error(`unexpected table ${rec.table}`);
          if (closed.has(rec.table)) throw new Error(`more rows for ${rec.table} after it was finished`);
          // Tables arrive in the announced order; none may be revisited.
          for (const t of order.slice(0, order.indexOf(rec.table))) if (!closed.has(t)) throw new Error(`${rec.table} arrived before ${t}`);
          if (chunkSum(rec.rows) !== rec.sum) throw new Error(`chunk ${rec.n} of ${rec.table} is corrupt (checksum)`);
          await this.insertChunk(conn, rec.table, rec.rows);
          expectedTables.set(rec.table, (expectedTables.get(rec.table) ?? 0) + rec.rows.length);
          totalRows += rec.rows.length;
        } else if (rec.t === 'table') {
          for (const t of order.slice(0, order.indexOf(rec.table))) if (!closed.has(t)) throw new Error(`${rec.table} finished before ${t}`);
          await this.verifyTable(conn, rec.table, rec.rows, rec.digest, expectedTables.get(rec.table) ?? 0);
          closed.add(rec.table);
        } else if (rec.t === 'end') {
          if (rec.chunks !== expectedChunk - 1) throw new Error(`the snapshot says ${rec.chunks} chunks, ${expectedChunk - 1} arrived`);
          if (closed.size !== order.length) throw new Error(`only ${closed.size} of ${order.length} tables were finished`);
          ended = true;
        }
      }
      if (!begin || !ended) throw new Error('the snapshot stream ended early');

      await this.verifyForeignKeys(conn);
      await conn.query('BEGIN');
      await setState(conn, {
        [STATE.snapshotLsn]: begin.snapshot,
        [STATE.snapshotTenant]: begin.tenantId,
        [STATE.snapshotAt]: new Date().toISOString(),
        [STATE.pullCursor]: begin.xmin,
        [STATE.pullUpper]: null,
        [STATE.pullLastSeq]: null,
        [STATE.snapshotState]: 'COMPLETE',
        [STATE.snapshotError]: null,
        [STATE.snapshotComplete]: 'true', // last, in the same transaction as the position the pull will resume from
      });
      await conn.query('COMMIT');
      return { tables: order.length, rows: totalRows };
    } finally {
      await conn.query('ROLLBACK').catch(() => undefined);
      await conn.query('RESET session_replication_role').catch(() => undefined);
      await conn.query('RESET TIME ZONE').catch(() => undefined);
      conn.release();
    }
  }

  private async insertChunk(conn: PoolClient, table: string, rows: Record<string, unknown>[]) {
    const T = q(table);
    await conn.query('BEGIN');
    try {
      await conn.query(`SELECT set_config('sync.applying', 'on', true)`);
      await conn.query(
        `INSERT INTO ${T} SELECT (jsonb_populate_record(null::${T}, pg_temp.sync_decode(r.value, $2))).* FROM jsonb_array_elements($1::jsonb) AS r`,
        [JSON.stringify(rows), T],
      );
      await conn.query('COMMIT');
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => undefined);
      throw new Error(`loading ${table} failed: ${(err as Error).message}`);
    }
  }

  /** What is stored must have the cloud's row count and content hash, not just match what was received. */
  private async verifyTable(conn: PoolClient, table: string, cloudRows: number, cloudDigest: string, received: number) {
    if (received !== cloudRows) throw new Error(`${table}: received ${received} rows, the cloud has ${cloudRows}`);
    const d = await conn.query(digestSql(table));
    if (Number(d.rows[0].n) !== cloudRows) throw new Error(`${table}: ${d.rows[0].n} rows stored, expected ${cloudRows}`);
    if (d.rows[0].digest !== cloudDigest) throw new Error(`${table}: stored content differs from the cloud's (hash mismatch)`);
  }

  /** With checks off during the load, prove no row points at a row that does not exist. */
  private async verifyForeignKeys(conn: PoolClient) {
    const fks = await conn.query(
      `SELECT replace(c.conrelid::regclass::text, '"', '') AS child, ca.attname AS col,
              replace(c.confrelid::regclass::text, '"', '') AS parent, pa.attname AS refcol
         FROM pg_constraint c
         JOIN pg_attribute ca ON ca.attrelid = c.conrelid AND ca.attnum = c.conkey[1]
         JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]
         JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE c.contype = 'f' AND n.nspname = 'public' AND array_length(c.conkey, 1) = 1`,
    );
    const synced = new Set<string>(SNAPSHOT_TABLES);
    for (const fk of fks.rows) {
      if (!synced.has(fk.child)) continue;
      const r = await conn.query(
        `SELECT count(*)::int AS n FROM ${q(fk.child)} c WHERE c.${q(fk.col)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${q(fk.parent)} p WHERE p.${q(fk.refcol)} = c.${q(fk.col)})`,
      );
      if (r.rows[0].n > 0) throw new Error(`${r.rows[0].n} ${fk.child} row(s) point at a missing ${fk.parent} (${fk.col})`);
    }
  }

  async isComplete() {
    return (await getState(this.local, [STATE.snapshotComplete]))[STATE.snapshotComplete] === 'true';
  }
}
