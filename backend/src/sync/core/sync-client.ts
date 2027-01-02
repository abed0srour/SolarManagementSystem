import type { Pool } from 'pg';
import { installNorm } from './normalize';
import { schemaFingerprint } from './schema-fingerprint';
import { SyncBatch, SyncChangeRow, SyncRunResult, SyncTransport, refusal } from './types';

interface Group {
  batchId: string;
  txid: string;
  seqs: number[];
  changes: SyncChangeRow[];
}

/**
 * The desktop half of sync: reads the local change log and pushes it, in order,
 * one transaction (one batch) at a time.
 *
 * Rules that make it safe to kill at any moment:
 *  - a change is marked SENT only after the cloud has acknowledged its batch;
 *  - if the acknowledgement is lost, the next run asks the cloud which batch ids
 *    it already holds and marks those SENT instead of sending them again;
 *  - the first refused batch is PARKED and everything after it waits, so a later
 *    change can never land without the earlier one it depends on.
 */
export class SyncClient {
  constructor(
    private readonly local: Pool,
    private readonly transport: SyncTransport,
    private readonly deviceId: string,
    /** Anything the changes depend on that has to be there first, such as their pictures. */
    private readonly beforeSend?: () => Promise<void>,
  ) {}

  async pending(): Promise<number> {
    const r = await this.local.query(`SELECT count(*)::int AS n FROM "SyncChange" WHERE "status" = 'PENDING'`);
    return r.rows[0].n;
  }

  async parked(): Promise<number> {
    const r = await this.local.query(`SELECT count(*)::int AS n FROM "SyncChange" WHERE "status" = 'PARKED'`);
    return r.rows[0].n;
  }

  async run(): Promise<SyncRunResult> {
    const parked = await this.parked();
    if (parked > 0) return { status: 'BLOCKED', parked };

    const fingerprint = await schemaFingerprint(this.local);
    try {
      if ((await this.pending()) > 0) await this.beforeSend?.();
      // Read after that step, which may have changed what the changes say.
      const groups = await this.loadGroups();
      if (groups.length === 0) return { status: 'NOTHING' };

      const cloudFp = await this.transport.schema();
      if (cloudFp !== fingerprint) return { status: 'SCHEMA_MISMATCH', cloud: cloudFp, client: fingerprint };

      // Crash recovery: anything the cloud already applied must not be sent again.
      const already = new Set(await this.transport.applied(groups.map((g) => g.batchId)));
      let sent = 0;
      let batches = 0;
      for (const g of groups) {
        if (already.has(g.batchId)) {
          await this.mark(g, 'SENT');
          sent += g.seqs.length;
          batches++;
          continue;
        }
        const batch: SyncBatch = { id: g.batchId, deviceId: this.deviceId, schemaFingerprint: fingerprint, changes: g.changes };
        const res = await this.transport.push(batch);
        switch (res.status) {
          case 'APPLIED':
          case 'DUPLICATE':
            await this.mark(g, 'SENT');
            sent += g.seqs.length;
            batches++;
            break;
          case 'SCHEMA_MISMATCH':
            return { status: 'SCHEMA_MISMATCH', cloud: res.cloud, client: res.client };
          case 'CONFLICT':
          case 'FAILED': {
            const reason = res.status === 'CONFLICT' ? res.reason : res.error;
            await this.mark(g, 'PARKED', reason, res.changeSeq);
            return { status: 'PARKED', batchId: g.batchId, reason };
          }
        }
      }
      return { status: 'OK', sent, batches };
    } catch (err) {
      // Either way everything not yet acknowledged stays PENDING.
      const code = refusal(err);
      if (code) return { status: 'REFUSED', code, error: (err as Error).message };
      return { status: 'OFFLINE', error: (err as Error).message };
    }
  }

  private async loadGroups(): Promise<Group[]> {
    // Numbers leave the database as strings so JavaScript never rounds them.
    const conn = await this.local.connect();
    let res;
    try {
      await installNorm(conn);
      res = await conn.query(
        `SELECT "seq"::int AS seq, "txid"::text AS txid, "table", "op", "rowId", "tenantId",
                pg_temp.sync_encode("oldRow", quote_ident("table")) AS "oldRow", pg_temp.sync_encode("newRow", quote_ident("table")) AS "newRow", "meta"
           FROM "SyncChange" WHERE "status" = 'PENDING' ORDER BY "seq"`,
      );
    } finally {
      conn.release();
    }
    const byTx = new Map<string, Group>();
    for (const r of res.rows) {
      let g = byTx.get(r.txid);
      if (!g) {
        g = { batchId: `${this.deviceId}:${r.seq}`, txid: r.txid, seqs: [], changes: [] };
        byTx.set(r.txid, g);
      }
      g.seqs.push(r.seq);
      g.changes.push({
        seq: r.seq,
        table: r.table,
        op: r.op,
        rowId: r.rowId,
        tenantId: r.tenantId,
        oldRow: r.oldRow,
        newRow: r.newRow,
        meta: r.meta,
      });
    }
    // By the last change of each: a transaction that went on to touch a row another one had committed
    // meanwhile started first but depends on it, and always has the higher last number.
    const last = (g: Group) => g.seqs[g.seqs.length - 1];
    return [...byTx.values()].sort((a, b) => last(a) - last(b));
  }

  /**
   * The whole batch is parked together (it is applied all-or-nothing), but only the change the cloud
   * refused carries the error text, so the conflict screen can show which one it was.
   */
  private async mark(g: Group, status: 'SENT' | 'PARKED', error?: string, failingSeq?: number) {
    await this.local.query(
      `UPDATE "SyncChange" SET "status" = $2, "error" = CASE WHEN $4::int IS NULL OR "seq" = $4::int THEN $3 ELSE NULL END WHERE "seq" = ANY($1::int[])`,
      [g.seqs, status, error ?? null, failingSeq ?? null],
    );
  }
}
