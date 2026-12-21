/**
 * Offline sign-in, desktop app only.
 *
 * Everything here is inert on the website: `DESKTOP` is false unless the desktop build sets
 * NEXT_PUBLIC_DESKTOP=1, and every caller checks it first, so the website keeps its exact behaviour.
 *
 * With no internet, Supabase cannot sign anyone in. The desktop's local backend can instead (see
 * backend/src/auth/offline): it checks the password against a protected copy kept on this device and hands
 * back a 4-hour token signed with a key only this device holds. That token is kept in a cookie so the
 * middleware (which can only read cookies) and the API client (which attaches the Authorization header)
 * both see it. It lives exactly as long as the token does; the website's 2-hour session cap
 * (`lib/session`) does not apply to it, because the token's own expiry is the cap.
 *
 * Like the Supabase claims, the token is decoded here without verifying it. That only decides what to show;
 * the local backend verifies it on every request.
 */
import axios from 'axios';
import { decodeJwt } from './claims';

export const DESKTOP = process.env.NEXT_PUBLIC_DESKTOP === '1';

export const OFFLINE_COOKIE = 'sms_offline';
const OFFLINE_ISSUER = 'sms-offline';
/** Ask for a fresh 4 hours when less than this is left. */
const RENEW_WHEN_LEFT_MS = 30 * 60 * 1000;

export interface OfflineSession {
  token: string;
  expiresAt: string;
}

/** The token if it is an unexpired offline token, else null. Safe to call on the edge (no browser APIs). */
export function validOfflineToken(token: string | null | undefined, now = Date.now()): string | null {
  if (!token) return null;
  const p = decodeJwt(token);
  if (!p || p.iss !== OFFLINE_ISSUER || p.offline !== true || typeof p.exp !== 'number') return null;
  return p.exp * 1000 > now ? token : null;
}

/** Is this token meant for the offline path (expired or not)? */
export function isOfflineToken(token: string | null | undefined): boolean {
  return !!token && decodeJwt(token)?.iss === OFFLINE_ISSUER;
}

export function offlineTokenExpiry(token: string): number | null {
  const p = decodeJwt(token);
  return typeof p?.exp === 'number' ? p.exp * 1000 : null;
}

/* ----------------------------- browser side ----------------------------- */

export function readOfflineToken(): string | null {
  if (typeof document === 'undefined') return null;
  const m = document.cookie.match(new RegExp(`(?:^|; )${OFFLINE_COOKIE}=([^;]*)`));
  return validOfflineToken(m ? decodeURIComponent(m[1]) : null);
}

export function writeOfflineSession(s: OfflineSession) {
  const seconds = Math.max(Math.floor((new Date(s.expiresAt).getTime() - Date.now()) / 1000), 0);
  // Not Secure, for the same reason as the session-start cookie: the desktop app serves from http://localhost.
  document.cookie = `${OFFLINE_COOKIE}=${encodeURIComponent(s.token)}; Path=/; Max-Age=${seconds}; SameSite=Lax`;
}

export function clearOfflineSession() {
  if (typeof document === 'undefined') return;
  document.cookie = `${OFFLINE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

/** True when a sign-in failed because Supabase could not be reached, not because the credentials were wrong. */
export function isNetworkFailure(err: unknown): boolean {
  const e = err as { name?: string; status?: number; message?: string } | null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  return e?.name === 'AuthRetryableFetchError' || e?.status === 0 || /failed to fetch|network|load failed|fetch failed/i.test(e?.message ?? '');
}

/** A message from the local backend ("Too many wrong passwords. Try again in 30 seconds.") or a plain fallback. */
export function offlineErrorMessage(err: unknown): string {
  const data = (err as any)?.response?.data;
  const m = data?.message;
  return (Array.isArray(m) ? m.join('; ') : m) ?? (err as Error)?.message ?? 'Offline sign-in failed';
}

/** Sign in with no internet. Throws the backend's reason (wrong password, locked, expired, ...). */
export async function offlineLogin(email: string, password: string): Promise<OfflineSession> {
  const res = await axios.post('/api/auth/offline/login', { email, password });
  const body = res.data?.success === true && 'data' in res.data ? res.data.data : res.data;
  const session: OfflineSession = { token: body.token, expiresAt: body.expiresAt };
  writeOfflineSession(session);
  return session;
}

/** After an online sign-in: remember this person on this device so they can sign in offline later. Never blocks the sign-in. */
export async function enrollOffline(accessToken: string, password: string): Promise<void> {
  try {
    await axios.post('/api/auth/offline/enroll', { password }, { headers: { Authorization: `Bearer ${accessToken}` } });
  } catch {
    /* offline sign-in just stays unavailable; the online sign-in is unaffected */
  }
}

let renewing: Promise<void> | null = null;

/** Top the session up to 4 hours again when it is close to ending. Failure is fine: it simply runs out. */
export function renewOfflineIfNeeded(token: string): Promise<void> {
  const exp = offlineTokenExpiry(token);
  if (exp === null || exp - Date.now() > RENEW_WHEN_LEFT_MS) return Promise.resolve();
  return (renewing ??= axios
    .post('/api/auth/offline/renew', undefined, { headers: { Authorization: `Bearer ${token}` } })
    .then((res) => {
      const body = res.data?.success === true && 'data' in res.data ? res.data.data : res.data;
      writeOfflineSession({ token: body.token, expiresAt: body.expiresAt });
    })
    .catch(() => undefined)
    .finally(() => {
      renewing = null;
    }));
}
