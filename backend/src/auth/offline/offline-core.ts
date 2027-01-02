import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt, timingSafeEqual } from 'crypto';
import type { Pool } from 'pg';
import { getState, STATE } from '../../sync/core/sync-state';
import { SupabaseClaims } from '../supabase-claims';

/**
 * Offline sign-in for the desktop app.
 *
 * Online, people sign in with Supabase. With no internet that is impossible, so after an online sign-in the
 * device keeps a small, protected record of the person (table "DeviceCredential", never synced):
 *
 *   password  -> scrypt hash only
 *   claims + this device's own Supabase refresh token -> AES-256-GCM blob; the key comes from Electron safeStorage (DPAPI)
 *
 * Offline, the right password earns a 4-hour token signed with a key only this device knows. The token is
 * accepted by the local backend only; the cloud never sees it. Every time the device is online the record is
 * quietly checked against Supabase: if the account was deactivated, its session revoked or its store suspended,
 * the record is wiped and offline sign-in stops. A record not confirmed for 7 days stops working by itself.
 */

type Db = Pick<Pool, 'query'>;

export const OFFLINE_ISSUER = 'sms-offline';
export const OFFLINE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const OFFLINE_TOKEN_TTL_S = 4 * 3600;
const MAX_PASSWORD_LENGTH = 1024;

export type OfflineErrorCode =
  | 'NOT_CONFIGURED'
  | 'NOT_BOOTSTRAPPED'
  | 'INVALID_CREDENTIALS'
  | 'LOCKED'
  | 'REVOKED'
  | 'TENANT_MISMATCH'
  | 'EXPIRED_OFFLINE'
  | 'BAD_TOKEN'
  | 'ENROLL_REFUSED'
  | 'NEEDS_INTERNET';

export class OfflineAuthError extends Error {
  constructor(
    public readonly code: OfflineErrorCode,
    message: string,
    public readonly status: number,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export interface OfflineConfig {
  /** 32 random bytes. In the app it is unsealed by Electron safeStorage and handed to the backend at start. */
  vaultKey: Buffer;
  now?: () => Date;
  maxAgeMs?: number;
  tokenTtlSeconds?: number;
}

/** What Supabase answered for a sign-in or a refresh: a fresh refresh token and the (already verified) claims. */
export interface GrantResult {
  refreshToken: string;
  claims: SupabaseClaims;
}
/** Thrown by a gateway when Supabase said no (bad password, revoked session, banned user). Anything else thrown means "could not reach it". */
export class GatewayRejected extends Error {}
export interface SupabaseGateway {
  signIn(email: string, password: string): Promise<GrantResult>;
  refresh(refreshToken: string): Promise<GrantResult>;
}

export interface OfflineSession {
  token: string;
  expiresAt: string;
  claims: SupabaseClaims;
}

/** A 32-byte key from a base64 string, or null when it is missing or the wrong size. */
export function parseVaultKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  const b = Buffer.from(raw, 'base64');
  return b.length === 32 ? b : null;
}

const nowOf = (cfg: OfflineConfig) => (cfg.now ?? (() => new Date()))();
const maxAge = (cfg: OfflineConfig) => cfg.maxAgeMs ?? OFFLINE_MAX_AGE_MS;

/* ------------------------------- crypto ------------------------------- */

const subKey = (cfg: OfflineConfig, purpose: string) => createHmac('sha256', cfg.vaultKey).update(`sms-offline:${purpose}`).digest();

export function seal(cfg: OfflineConfig, value: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', subKey(cfg, 'seal'), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

export function unseal<T>(cfg: OfflineConfig, blob: string): T {
  const [v, iv, tag, ct] = blob.split('.');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('unreadable');
  const d = createDecipheriv('aes-256-gcm', subKey(cfg, 'seal'), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8')) as T;
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function scryptAsync(password: string, salt: Buffer, p: { N: number; r: number; p: number; keylen: number }): Promise<Buffer> {
  return new Promise((res, rej) => scrypt(password, salt, p.keylen, { N: p.N, r: p.r, p: p.p, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, N, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64url');
  const got = await scryptAsync(password, Buffer.from(salt, 'base64url'), { N: +N, r: +r, p: +p, keylen: want.length });
  return got.length === want.length && timingSafeEqual(got, want);
}

/* -------------------------------- token -------------------------------- */

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

function signToken(cfg: OfflineConfig, payload: Record<string, unknown>): string {
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64(payload);
  const sig = createHmac('sha256', subKey(cfg, 'token')).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

function decodePayload(token: string): Record<string, any> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Cheap check, no verification: "is this meant for the offline path?" */
export function isOfflineToken(token: string): boolean {
  return decodePayload(token)?.iss === OFFLINE_ISSUER;
}

function verifySignature(cfg: OfflineConfig, token: string): Record<string, any> {
  const bad = () => new OfflineAuthError('BAD_TOKEN', 'Invalid or expired offline session', 401);
  const [head, body, sig] = token.split('.');
  if (!head || !body || !sig) throw bad();
  const want = createHmac('sha256', subKey(cfg, 'token')).update(`${head}.${body}`).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw bad();
  const payload = decodePayload(token);
  if (!payload || payload.iss !== OFFLINE_ISSUER || payload.offline !== true) throw bad();
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= nowOf(cfg).getTime()) throw bad();
  return payload;
}

/* ------------------------------ credentials ------------------------------ */

interface CredRow {
  id: string;
  email: string;
  userId: string;
  tenantId: string;
  passwordHash: string;
  sealed: string;
  lastOnlineVerifiedAt: Date;
  failedAttempts: number;
  lockedUntil: Date | null;
  revokedAt: Date | null;
}
interface Sealed {
  refreshToken: string;
  claims: SupabaseClaims;
}

const SELECT = `SELECT "id"::text AS "id","email","userId","tenantId","passwordHash","sealed","lastOnlineVerifiedAt","failedAttempts","lockedUntil","revokedAt" FROM "DeviceCredential"`;

/** The store this device was bootstrapped for. Offline sign-in works for that store only. */
export async function lockedTenant(db: Db): Promise<string | null> {
  const s = await getState(db, [STATE.snapshotComplete, STATE.snapshotTenant]);
  return s[STATE.snapshotComplete] === 'true' && s[STATE.snapshotTenant] ? s[STATE.snapshotTenant]! : null;
}

/** Seconds a device refuses further attempts after this many wrong passwords in a row: 3 free tries, then 30 s doubling, capped at 1 h. */
export function backoffSeconds(failedAttempts: number): number {
  return failedAttempts < 3 ? 0 : Math.min(30 * 2 ** (failedAttempts - 3), 3600);
}

/** Per-credential lifetime check shared by sign-in, renewal and every offline request. */
function assertUsable(cfg: OfflineConfig, cred: CredRow, tenant: string | null) {
  if (cred.revokedAt || !cred.passwordHash) throw new OfflineAuthError('REVOKED', 'This account was turned off. Sign in online to use the app again.', 403);
  if (!tenant) throw new OfflineAuthError('NOT_BOOTSTRAPPED', 'This device has no store data yet. Connect to the internet and sign in online first.', 403);
  if (cred.tenantId !== tenant) throw new OfflineAuthError('TENANT_MISMATCH', 'This account belongs to a different store than the one on this device.', 403);
  if (nowOf(cfg).getTime() - new Date(cred.lastOnlineVerifiedAt).getTime() > maxAge(cfg))
    throw new OfflineAuthError('EXPIRED_OFFLINE', 'Offline sign-in has expired (7 days without an online check). Connect to the internet and sign in.', 403);
}

function issue(cfg: OfflineConfig, cred: CredRow, claims: SupabaseClaims): OfflineSession {
  const iat = Math.floor(nowOf(cfg).getTime() / 1000);
  const exp = iat + (cfg.tokenTtlSeconds ?? OFFLINE_TOKEN_TTL_S);
  const out: SupabaseClaims = { ...claims, exp, tenant_status: 'ACTIVE', is_active: true };
  const token = signToken(cfg, { ...out, iss: OFFLINE_ISSUER, offline: true, sid: cred.id, iat });
  return { token, expiresAt: new Date(exp * 1000).toISOString(), claims: out };
}

async function revokeRow(db: Db, cfg: OfflineConfig, id: string) {
  await db.query(`UPDATE "DeviceCredential" SET "revokedAt" = $2, "passwordHash" = '', "sealed" = '', "updatedAt" = now() WHERE "id" = $1::uuid`, [id, nowOf(cfg)]);
}

/* -------------------------------- enroll -------------------------------- */

/**
 * Turn on offline sign-in for a person who is online right now. The password is proven to Supabase (a sign-in the
 * device makes for itself, which also gives it a refresh token of its own that the browser never rotates).
 */
export async function enroll(db: Db, cfg: OfflineConfig, gw: SupabaseGateway, input: { email: string; password: string; expectUserId?: string }) {
  if (!input.email || !input.password || input.password.length > MAX_PASSWORD_LENGTH) throw new OfflineAuthError('INVALID_CREDENTIALS', 'Email and password are required', 400);

  let grant: GrantResult;
  try {
    grant = await gw.signIn(input.email, input.password);
  } catch (e) {
    if (e instanceof GatewayRejected) throw new OfflineAuthError('INVALID_CREDENTIALS', 'Wrong email or password', 401);
    throw new OfflineAuthError('NEEDS_INTERNET', 'Turning on offline sign-in needs an internet connection', 503);
  }
  const c = grant.claims;
  if (input.expectUserId && c.sub !== input.expectUserId) throw new OfflineAuthError('ENROLL_REFUSED', 'That password belongs to a different account', 403);
  if (!c.tenant_id || c.role === 'super_admin' || c.app_role === 'SUPER_ADMIN') throw new OfflineAuthError('ENROLL_REFUSED', 'Platform accounts cannot sign in offline', 403);
  if (c.is_active === false || (c.tenant_status && !['ACTIVE', 'UNKNOWN'].includes(c.tenant_status))) throw new OfflineAuthError('ENROLL_REFUSED', 'This account or store is not active', 403);
  const locked = await lockedTenant(db);
  if (locked && locked !== c.tenant_id) throw new OfflineAuthError('TENANT_MISMATCH', 'This device holds a different store', 403);

  const email = (c.email ?? input.email).trim().toLowerCase();
  const r = await db.query(
    `INSERT INTO "DeviceCredential" ("email","userId","tenantId","passwordHash","sealed","lastOnlineVerifiedAt")
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (lower("email")) DO UPDATE SET "userId" = EXCLUDED."userId", "tenantId" = EXCLUDED."tenantId",
       "passwordHash" = EXCLUDED."passwordHash", "sealed" = EXCLUDED."sealed", "lastOnlineVerifiedAt" = EXCLUDED."lastOnlineVerifiedAt",
       "failedAttempts" = 0, "lockedUntil" = NULL, "revokedAt" = NULL, "updatedAt" = now()
     RETURNING "id"::text AS "id"`,
    [email, c.sub, c.tenant_id, await hashPassword(input.password), seal(cfg, { refreshToken: grant.refreshToken, claims: c } satisfies Sealed), nowOf(cfg)],
  );
  return { enabled: true, id: r.rows[0].id as string };
}

/* --------------------------------- login --------------------------------- */

const DUMMY_HASH_PROMISE = hashPassword('not-a-real-password');

export async function login(db: Db, cfg: OfflineConfig, input: { email: string; password: string }): Promise<OfflineSession> {
  const email = (input.email ?? '').trim().toLowerCase();
  const password = input.password ?? '';
  if (!email || !password || password.length > MAX_PASSWORD_LENGTH) throw new OfflineAuthError('INVALID_CREDENTIALS', 'Wrong email or password', 401);

  const rows = (await db.query(`${SELECT} WHERE lower("email") = $1`, [email])).rows as CredRow[];
  const cred = rows[0];
  if (!cred) {
    await verifyPassword(password, await DUMMY_HASH_PROMISE); // same work as a real attempt, so timing does not reveal who has an account here
    throw new OfflineAuthError('INVALID_CREDENTIALS', 'Wrong email or password', 401);
  }

  assertUsable(cfg, cred, await lockedTenant(db));

  const now = nowOf(cfg);
  const refuseLocked = (until: string | Date | null) => {
    if (!until || new Date(until).getTime() <= now.getTime()) return;
    const wait = Math.ceil((new Date(until).getTime() - now.getTime()) / 1000);
    throw new OfflineAuthError('LOCKED', `Too many wrong passwords. Try again in ${wait} seconds.`, 429, wait);
  };
  refuseLocked(cred.lockedUntil);

  // Counted as wrong before it is checked, and cleared below if it was right: attempts sent together
  // would otherwise all pass the lock before any failure was recorded.
  const claimed = await db.query(
    `UPDATE "DeviceCredential" SET "failedAttempts" = "failedAttempts" + 1,
       "lockedUntil" = CASE WHEN "failedAttempts" + 1 >= 3 THEN $2::timestamptz + (LEAST(30 * power(2, "failedAttempts" + 1 - 3), 3600) * interval '1 second') ELSE NULL END,
       "updatedAt" = now()
     WHERE "id" = $1::uuid AND ("lockedUntil" IS NULL OR "lockedUntil" <= $2::timestamptz)
     RETURNING "failedAttempts"`,
    [cred.id, now],
  );
  if (!claimed.rows[0]) {
    const again = (await db.query(`SELECT "lockedUntil" FROM "DeviceCredential" WHERE "id" = $1::uuid`, [cred.id])).rows[0];
    refuseLocked(again?.lockedUntil ?? null);
    throw new OfflineAuthError('INVALID_CREDENTIALS', 'Wrong email or password', 401);
  }

  if (!(await verifyPassword(password, cred.passwordHash))) {
    const wait = backoffSeconds(claimed.rows[0].failedAttempts);
    throw new OfflineAuthError('INVALID_CREDENTIALS', wait ? `Wrong email or password. Locked for ${wait} seconds.` : 'Wrong email or password', 401, wait || undefined);
  }

  let sealed: Sealed;
  try {
    sealed = unseal<Sealed>(cfg, cred.sealed);
  } catch {
    await revokeRow(db, cfg, cred.id); // cannot be read (key changed): it is of no use, sign in online to rebuild it
    throw new OfflineAuthError('REVOKED', 'Offline sign-in must be set up again. Sign in online.', 403);
  }
  await db.query(`UPDATE "DeviceCredential" SET "failedAttempts" = 0, "lockedUntil" = NULL WHERE "id" = $1::uuid`, [cred.id]);
  return issue(cfg, cred, sealed.claims);
}

/* ------------------------ token check, renew, revalidate ------------------------ */

async function credentialOf(db: Db, sid: unknown): Promise<CredRow> {
  const rows = typeof sid === 'string' ? ((await db.query(`${SELECT} WHERE "id" = $1::uuid`, [sid]).catch(() => ({ rows: [] }))).rows as CredRow[]) : [];
  if (!rows[0]) throw new OfflineAuthError('BAD_TOKEN', 'Invalid or expired offline session', 401);
  return rows[0];
}

/** Used by the request guard on every offline request: signature and expiry, then "is this person still allowed on this device?" */
export async function verifyOfflineToken(db: Db, cfg: OfflineConfig, token: string): Promise<SupabaseClaims> {
  const payload = verifySignature(cfg, token);
  const cred = await credentialOf(db, payload.sid);
  try {
    assertUsable(cfg, cred, await lockedTenant(db));
  } catch (e) {
    if (e instanceof OfflineAuthError) throw new OfflineAuthError(e.code, e.message, 401); // a dead session is "not signed in", not "forbidden"
    throw e;
  }
  const { iss: _i, offline: _o, sid: _s, iat: _t, ...claims } = payload;
  return claims as SupabaseClaims;
}

/** A new 4-hour token for a session that is still valid. A lapsed session has to sign in again with the password. */
export async function renew(db: Db, cfg: OfflineConfig, token: string): Promise<OfflineSession> {
  await verifyOfflineToken(db, cfg, token);
  const cred = await credentialOf(db, verifySignature(cfg, token).sid);
  return issue(cfg, cred, unseal<Sealed>(cfg, cred.sealed).claims);
}

export type RevalidateStatus = 'VERIFIED' | 'REVOKED' | 'NETWORK';

/**
 * Ask Supabase whether each remembered account is still good. A "no" wipes the record and locks offline sign-in;
 * "could not reach Supabase" changes nothing (being offline is not a reason to lock anyone out).
 */
export async function revalidate(db: Db, cfg: OfflineConfig, gw: SupabaseGateway): Promise<Array<{ email: string; status: RevalidateStatus }>> {
  const rows = (await db.query(`${SELECT} WHERE "revokedAt" IS NULL AND "sealed" <> ''`)).rows as CredRow[];
  const out: Array<{ email: string; status: RevalidateStatus }> = [];
  for (const cred of rows) {
    let sealed: Sealed;
    try {
      sealed = unseal<Sealed>(cfg, cred.sealed);
    } catch {
      await revokeRow(db, cfg, cred.id);
      out.push({ email: cred.email, status: 'REVOKED' });
      continue;
    }
    let grant: GrantResult;
    try {
      grant = await gw.refresh(sealed.refreshToken);
    } catch (e) {
      if (e instanceof GatewayRejected) {
        await revokeRow(db, cfg, cred.id);
        out.push({ email: cred.email, status: 'REVOKED' });
      } else out.push({ email: cred.email, status: 'NETWORK' });
      continue;
    }
    const c = grant.claims;
    const bad = c.sub !== cred.userId || c.tenant_id !== cred.tenantId || c.is_active === false || (c.tenant_status && !['ACTIVE', 'UNKNOWN'].includes(c.tenant_status));
    if (bad) {
      await revokeRow(db, cfg, cred.id);
      out.push({ email: cred.email, status: 'REVOKED' });
      continue;
    }
    await db.query(`UPDATE "DeviceCredential" SET "sealed" = $2, "lastOnlineVerifiedAt" = $3, "updatedAt" = now() WHERE "id" = $1::uuid AND "revokedAt" IS NULL`, [
      cred.id,
      seal(cfg, { refreshToken: grant.refreshToken, claims: c } satisfies Sealed),
      nowOf(cfg),
    ]);
    out.push({ email: cred.email, status: 'VERIFIED' });
  }
  return out;
}
