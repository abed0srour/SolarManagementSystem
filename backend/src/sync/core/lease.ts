import { createHash, randomUUID } from 'crypto';
import type { Pool } from 'pg';
import { getState, setState, STATE } from './sync-state';
import { LeaseGrant, LeaseRequest, LeaseResponse, LeaseTransport } from './types';

/**
 * Offline document numbers (INV-00042 ...).
 *
 * Online, the cloud's NumberSequence hands out one number at a time. Offline there is no cloud, so the desktop
 * reserves a BLOCK of numbers while it can: the cloud moves the counter forward by the block size in one atomic
 * UPDATE, and the numbers inside belong to that desktop alone.
 *
 *   cloud   grantLease()    reserve a block (idempotent by request id)
 *   desktop takeNumber()    use the next number of a block, inside the document's own transaction
 *   desktop refillLeases()  ask for new blocks when one is running low (never inside a document transaction)
 *
 * Running out while offline never blocks a sale: numbers continue under this device's own overflow prefix
 * ("DA1B2C3-INV-00001"). The prefix comes from the device id and is stored in SyncState, so two PCs that both run
 * out offline can never produce the same number; it never equals a cloud number because those never start with it.
 */

export const LEASE_BLOCK = 40;
export const LEASE_LOW = 10;
export const MAX_LEASE_COUNT = 100;
/** Only for a device with no id yet (not seen in real use: the id exists before the first sale). */
export const DEFAULT_OVERFLOW_PREFIX = 'D0-';

/** 'D' + 6 hex characters of the device id's hash + '-': 16 million possibilities, stable for the device's life. */
export function overflowPrefixFor(deviceId: string): string {
  return 'D' + createHash('sha256').update(deviceId).digest('hex').slice(0, 6).toUpperCase() + '-';
}

/** Reads this device's overflow prefix, assigning and storing it the first time. Safe to call repeatedly and at once. */
export async function ensureOverflowPrefix(db: Queryable, deviceId: string | undefined): Promise<string> {
  if (!deviceId) return DEFAULT_OVERFLOW_PREFIX;
  await db.query(`INSERT INTO "SyncState" ("key","value") VALUES ('lease.overflowPrefix',$1) ON CONFLICT ("key") DO NOTHING`, [overflowPrefixFor(deviceId)]);
  return (await db.query(`SELECT "value" FROM "SyncState" WHERE "key" = 'lease.overflowPrefix'`)).rows[0].value as string;
}
// The table checks nextValue <= rangeEnd + 1 in a 32-bit integer, so stay clear of the very top.
const OVERFLOW_END = 2000000000;

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/* --------------------------------- cloud --------------------------------- */

export class LeaseInputError extends Error {}

function validate(req: LeaseRequest) {
  if (!req || typeof req.requestId !== 'string' || !req.requestId || req.requestId.length > 100) throw new LeaseInputError('requestId is required');
  if (typeof req.deviceId !== 'string' || !req.deviceId || req.deviceId.length > 100) throw new LeaseInputError('deviceId is required');
  if (!Array.isArray(req.items) || req.items.length === 0 || req.items.length > 50) throw new LeaseInputError('items must hold 1 to 50 entries');
  const seen = new Set<string>();
  for (const it of req.items) {
    if (!it || typeof it.entity !== 'string' || !it.entity) throw new LeaseInputError('entity is required');
    if (!Number.isInteger(it.count) || it.count < 1 || it.count > MAX_LEASE_COUNT) throw new LeaseInputError(`count must be 1 to ${MAX_LEASE_COUNT}`);
    if (seen.has(it.entity)) throw new LeaseInputError(`entity ${it.entity} listed twice`);
    seen.add(it.entity);
  }
}

/**
 * Reserve blocks for one store. All entities of a request commit together or not at all, and asking again with
 * the same requestId returns the same blocks and moves nothing (a lost reply costs no numbers).
 */
export async function grantLease(pool: Pool, tenantId: string, req: LeaseRequest): Promise<LeaseResponse> {
  validate(req);
  for (let attempt = 1; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const grants: LeaseGrant[] = [];
      const missing: string[] = [];
      for (const { entity, count } of req.items) {
        const known = await c.query(
          `SELECT "rangeStart", "rangeEnd" FROM "SyncNumberGrant" WHERE "tenantId" = $1 AND "requestId" = $2 AND "entity" = $3`,
          [tenantId, req.requestId, entity],
        );
        if (known.rows[0]) {
          grants.push({ entity, rangeStart: known.rows[0].rangeStart, rangeEnd: known.rows[0].rangeEnd });
          continue;
        }
        // The one statement that reserves: concurrent requests queue on this row and get disjoint blocks.
        const moved = await c.query(
          `UPDATE "NumberSequence" SET "nextNumber" = "nextNumber" + $3 WHERE "tenantId" = $1 AND "entity" = $2 RETURNING "nextNumber" - $3 AS "start"`,
          [tenantId, entity, count],
        );
        if (!moved.rows[0]) {
          missing.push(entity);
          continue;
        }
        const start = Number(moved.rows[0].start);
        await c.query(
          `INSERT INTO "SyncNumberGrant" ("tenantId","requestId","entity","deviceId","rangeStart","rangeEnd") VALUES ($1,$2,$3,$4,$5,$6)`,
          [tenantId, req.requestId, entity, req.deviceId, start, start + count - 1],
        );
        grants.push({ entity, rangeStart: start, rangeEnd: start + count - 1 });
      }
      await c.query('COMMIT');
      return { grants, missing };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      // Same request id arrived twice at once: the loser rolled back (its counter move is undone); read the winner's grant.
      if ((e as { code?: string }).code === '23505' && attempt < 3) continue;
      throw e;
    } finally {
      c.release();
    }
  }
}

/* -------------------------------- desktop -------------------------------- */

export interface TakenNumber {
  number: string;
  /** True when the blocks were used up and the overflow prefix was used. */
  overflow: boolean;
  /** Numbers left in the reserved blocks (0 once overflowing). */
  remaining: number;
}

const pad = (n: number, width: number) => String(n).padStart(width, '0');

/**
 * Next number for `entity`, using the caller's transaction: if the document insert rolls back, so does the
 * number, so a crash or a failed save never burns one. Calls for the same entity queue on an advisory lock that
 * lasts to the end of the transaction, so two documents can never get the same number.
 */
export async function takeNumber(db: Queryable, tenantId: string, entity: string): Promise<TakenNumber> {
  await db.query(`SELECT 1 AS "ok" FROM (SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))) AS "l"`, [`numlease:${tenantId}:${entity}`]);

  const seq = (await db.query(`SELECT "prefix", "padding" FROM "NumberSequence" WHERE "tenantId" = $1 AND "entity" = $2`, [tenantId, entity])).rows[0];
  if (!seq) throw new Error(`No number sequence for ${entity}`);
  const width = Number(seq.padding);

  const open = (
    await db.query(
      `SELECT "id"::text AS "id" FROM "NumberLease"
        WHERE "tenantId" = $1 AND "entity" = $2 AND "prefix" = '' AND "nextValue" <= "rangeEnd"
        ORDER BY "rangeStart" LIMIT 1`,
      [tenantId, entity],
    )
  ).rows[0];

  if (open) {
    const n = Number(
      (await db.query(`UPDATE "NumberLease" SET "nextValue" = "nextValue" + 1 WHERE "id" = $1::uuid RETURNING "nextValue" - 1 AS "n"`, [open.id])).rows[0].n,
    );
    const left = await db.query(
      `SELECT COALESCE(sum("rangeEnd" - "nextValue" + 1), 0)::int AS "left" FROM "NumberLease" WHERE "tenantId" = $1 AND "entity" = $2 AND "prefix" = ''`,
      [tenantId, entity],
    );
    return { number: `${seq.prefix}${pad(n, width)}`, overflow: false, remaining: Number(left.rows[0].left) };
  }

  // Blocks used up and the cloud cannot be asked: keep selling under the overflow prefix.
  const st = await getState(db as never, [STATE.deviceId, STATE.overflowPrefix]);
  const prefix = st[STATE.overflowPrefix] || (await ensureOverflowPrefix(db, st[STATE.deviceId]));
  await db.query(
    `INSERT INTO "NumberLease" ("tenantId","entity","prefix","rangeStart","rangeEnd","nextValue","deviceId") VALUES ($1,$2,$3,1,$4,1,$5)
     ON CONFLICT ("tenantId","entity","prefix","rangeStart") DO NOTHING`,
    [tenantId, entity, prefix, OVERFLOW_END, st[STATE.deviceId] ?? 'local'],
  );
  const n = Number(
    (
      await db.query(
        `UPDATE "NumberLease" SET "nextValue" = "nextValue" + 1 WHERE "tenantId" = $1 AND "entity" = $2 AND "prefix" = $3 AND "rangeStart" = 1 RETURNING "nextValue" - 1 AS "n"`,
        [tenantId, entity, prefix],
      )
    ).rows[0].n,
  );
  return { number: `${prefix}${seq.prefix}${pad(n, width)}`, overflow: true, remaining: 0 };
}

export interface RefillResult {
  status: 'OK' | 'OFFLINE' | 'SKIPPED';
  granted: number;
  why?: string;
  error?: string;
}

/**
 * Top up blocks that are running low (or missing, as right after the first snapshot). Safe to call at any time and
 * any number of times. The request is written down BEFORE it is sent, so if the reply is lost (crash, dropped
 * connection) the next call repeats the same request id and receives the same blocks.
 */
export async function refillLeases(local: Pool, transport: Partial<LeaseTransport>, opts: { block?: number; low?: number } = {}): Promise<RefillResult> {
  if (!transport.lease) return { status: 'SKIPPED', granted: 0, why: 'no lease transport' };
  const block = opts.block ?? LEASE_BLOCK;
  const low = opts.low ?? LEASE_LOW;

  const st = await getState(local, [STATE.snapshotComplete, STATE.snapshotTenant, STATE.deviceId, STATE.leasePending]);
  const tenantId = st[STATE.snapshotTenant];
  if (st[STATE.snapshotComplete] !== 'true' || !tenantId) return { status: 'SKIPPED', granted: 0, why: 'no snapshot yet' };
  const deviceId = st[STATE.deviceId] ?? 'local';

  let pending: LeaseRequest | undefined;
  if (st[STATE.leasePending]) {
    try {
      pending = JSON.parse(st[STATE.leasePending]!) as LeaseRequest;
    } catch {
      pending = undefined;
    }
  }
  if (!pending) {
    const rows = await local.query(
      `SELECT s."entity", COALESCE((SELECT sum(l."rangeEnd" - l."nextValue" + 1) FROM "NumberLease" l
                                     WHERE l."tenantId" = s."tenantId" AND l."entity" = s."entity" AND l."prefix" = ''), 0)::int AS "left"
         FROM "NumberSequence" s WHERE s."tenantId" = $1 ORDER BY s."entity"`,
      [tenantId],
    );
    const items = rows.rows.filter((r) => r.left <= low).map((r) => ({ entity: r.entity as string, count: block }));
    if (!items.length) return { status: 'OK', granted: 0 };
    pending = { requestId: randomUUID(), deviceId, items };
    await setState(local, { [STATE.leasePending]: JSON.stringify(pending) });
  }

  let reply: LeaseResponse;
  try {
    reply = await transport.lease(pending);
  } catch (e) {
    return { status: 'OFFLINE', granted: 0, error: (e as Error).message }; // the request stays written down for the retry
  }

  const c = await local.connect();
  try {
    await c.query('BEGIN');
    let granted = 0;
    for (const g of reply.grants) {
      const r = await c.query(
        `INSERT INTO "NumberLease" ("tenantId","entity","prefix","rangeStart","rangeEnd","nextValue","deviceId") VALUES ($1,$2,'',$3,$4,$3,$5)
         ON CONFLICT ("tenantId","entity","prefix","rangeStart") DO NOTHING`,
        [tenantId, g.entity, g.rangeStart, g.rangeEnd, deviceId],
      );
      granted += r.rowCount ?? 0;
    }
    await setState(c, { [STATE.leasePending]: null });
    await c.query('COMMIT');
    return { status: 'OK', granted };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
