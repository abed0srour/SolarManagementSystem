import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<Pool | PoolClient, 'query'>;

/** Keys kept in the desktop's SyncState table. */
export const STATE = {
  deviceId: 'deviceId',
  /** 'true' only after a snapshot was loaded and every table verified. */
  snapshotComplete: 'snapshot.complete',
  snapshotState: 'snapshot.state', // LOADING | COMPLETE | FAILED
  snapshotError: 'snapshot.error',
  snapshotLsn: 'snapshot.lsn', // the cloud transaction snapshot the data was read at (xmin:xmax:in-flight)
  snapshotTenant: 'snapshot.tenantId',
  snapshotAt: 'snapshot.at',
  /** Pull position: every cloud transaction older than this has been received. */
  pullCursor: 'pull.cursor',
  /** The window being read right now, and the last change number received in it. */
  pullUpper: 'pull.upper',
  pullLastSeq: 'pull.lastSeq',
  /** Number-block request written down before it is sent (see lease.ts), so a lost reply is retried, not repeated. */
  leasePending: 'lease.pending',
  /** Prefix used when the reserved blocks run out offline. Default D1-. */
  overflowPrefix: 'lease.overflowPrefix',
} as const;

export async function getState(db: Queryable, keys: string[]): Promise<Record<string, string | undefined>> {
  const r = await db.query(`SELECT "key", "value" FROM "SyncState" WHERE "key" = ANY($1::text[])`, [keys]);
  return Object.fromEntries(r.rows.map((x) => [x.key as string, x.value as string]));
}

/** null deletes the key. */
export async function setState(db: Queryable, entries: Record<string, string | null>) {
  for (const [key, value] of Object.entries(entries)) {
    if (value === null) await db.query(`DELETE FROM "SyncState" WHERE "key" = $1`, [key]);
    else
      await db.query(
        `INSERT INTO "SyncState" ("key","value") VALUES ($1,$2) ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = now()`,
        [key, value],
      );
  }
}

export async function snapshotComplete(db: Queryable): Promise<boolean> {
  return (await getState(db, [STATE.snapshotComplete]))[STATE.snapshotComplete] === 'true';
}
