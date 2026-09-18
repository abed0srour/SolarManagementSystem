/**
 * How long a sign-in lasts before the user has to type their password again.
 *
 * Supabase issues an access token with a two-hour life (`jwt_expiry` in
 * `supabase/config.toml`, or Authentication → Sessions on a hosted project)
 * and then quietly renews it with the refresh token, for as long as the tab
 * stays open. Left alone, that means a browser signed in on Monday is still
 * signed in on Friday — the token expiry is real but nobody ever meets it.
 *
 * So the expiry is paired with an absolute cap here. The moment a session is
 * first seen, its start is written to a cookie; two hours after that start the
 * session is finished, whatever the token says, and both the middleware and
 * the browser send the user back to `/login`.
 *
 * A cookie rather than `localStorage` because the middleware runs on the edge
 * and can only read cookies — the same reason Supabase keeps its own session
 * there. It is keyed by `session_id`, the one claim that survives a token
 * refresh, so renewing the token cannot silently restart the clock.
 *
 * This is a policy control, not a security boundary. Someone who clears the
 * cookie buys themselves the remainder of the token's own two hours and
 * nothing more: every `/api/*` call verifies the token's signature and expiry
 * server-side, and that is what actually ends the session.
 */

/** Absolute lifetime of one sign-in. Mirrors `jwt_expiry = 7200`. */
export const SESSION_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** Seconds, for `Max-Age` and for Supabase's own configuration. */
export const SESSION_MAX_AGE_SECONDS = SESSION_MAX_AGE_MS / 1000;

export const SESSION_START_COOKIE = 'sms_session_started';

/** Reason code carried to `/login` when the cap, rather than a sign-out, ended it. */
export const SESSION_EXPIRED_REASON = 'expired';

export interface SessionStart {
  /** The `session_id` claim this start belongs to. */
  sessionId: string;
  /** Epoch milliseconds. */
  startedAt: number;
}

/** `<session_id>.<epoch-ms>` — split rather than JSON to keep it cookie-safe. */
export function parseSessionStart(raw: string | undefined | null): SessionStart | null {
  if (!raw) return null;
  const at = raw.lastIndexOf('.');
  if (at <= 0) return null;
  const sessionId = raw.slice(0, at);
  const startedAt = Number(raw.slice(at + 1));
  if (!sessionId || !Number.isFinite(startedAt) || startedAt <= 0) return null;
  return { sessionId, startedAt };
}

export function formatSessionStart(start: SessionStart): string {
  return `${start.sessionId}.${start.startedAt}`;
}

/** When this session dies, or null when there is nothing to measure. */
export function sessionExpiresAt(start: SessionStart | null): number | null {
  return start ? start.startedAt + SESSION_MAX_AGE_MS : null;
}

/**
 * Whether the recorded start still covers this token.
 *
 * A start belonging to a different `session_id` is stale — a previous sign-in
 * in this browser — and says nothing about the current one. A start in the
 * future is a clock that moved and is treated the same way, rather than
 * granting an unbounded session.
 */
export function isSessionStartValid(
  start: SessionStart | null,
  sessionId: string | null | undefined,
  now = Date.now(),
): start is SessionStart {
  if (!start) return false;
  if (sessionId && start.sessionId !== sessionId) return false;
  return start.startedAt <= now + 60_000;
}

/** True once the cap has been reached. */
export function isSessionOverAge(start: SessionStart, now = Date.now()): boolean {
  return now - start.startedAt >= SESSION_MAX_AGE_MS;
}

/* ------------------------------------------------------------------ *
 * Browser side. The middleware reads the same cookie through Next's
 * request API, which is why the value format above is shared rather than
 * each side inventing its own.
 * ------------------------------------------------------------------ */

export function readSessionStart(): SessionStart | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(new RegExp(`(?:^|; )${SESSION_START_COOKIE}=([^;]*)`));
  return parseSessionStart(match ? decodeURIComponent(match[1]) : null);
}

export function writeSessionStart(start: SessionStart): void {
  if (typeof document === 'undefined') return;
  const value = encodeURIComponent(formatSessionStart(start));
  // Not `Secure`: the app is served over plain HTTP in local development, and
  // a cookie the browser refuses to set there would silently disable the cap
  // for every developer. It carries no secret — only when a session began.
  document.cookie = `${SESSION_START_COOKIE}=${value}; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; SameSite=Lax`;
}

/** Begin the clock for a sign-in, and hand back what was recorded. */
export function startSessionClock(sessionId: string | null | undefined, now = Date.now()): SessionStart | null {
  if (!sessionId) return null;
  const start = { sessionId, startedAt: now };
  writeSessionStart(start);
  return start;
}

export function clearSessionStart(): void {
  if (typeof document === 'undefined') return;
  document.cookie = `${SESSION_START_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}
