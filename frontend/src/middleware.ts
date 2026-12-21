import { NextRequest, NextResponse } from 'next/server';
import { updateSession } from './lib/supabase/middleware';
import { claimsFromToken, homeRouteFor, isSuperAdmin } from './lib/claims';
import {
  SESSION_EXPIRED_REASON,
  SESSION_MAX_AGE_SECONDS,
  SESSION_START_COOKIE,
  formatSessionStart,
  isSessionOverAge,
  isSessionStartValid,
  parseSessionStart,
} from './lib/session';
import { DESKTOP, OFFLINE_COOKIE, validOfflineToken } from './lib/offline-session';

/**
 * Route guarding and role-based redirection.
 *
 * Three jobs, in this order:
 *
 *  1. Refresh the Supabase session so a long-lived tab never lands on a page
 *     with an expired token.
 *  2. Enforce the absolute session cap, because step 1 would otherwise renew
 *     a sign-in forever — see `lib/session`.
 *  3. Decide, from the claims already in that token, whether this account
 *     belongs on this route — no database query, so it costs nothing per
 *     navigation.
 *
 * This is a UX gate, not the security boundary. The claims are decoded without
 * verifying the signature, so a forged cookie can get past it — and gets an
 * empty shell, because every `/api/*` call is independently verified by the
 * NestJS guard and every direct Supabase query by RLS. Authorization is
 * enforced where the data is, never here.
 */

/** Reachable without a session. */
const PUBLIC_PATHS = ['/login', '/forgot-password', '/reset-password', '/auth/callback'];

/**
 * Every cookie Supabase keeps the session in.
 *
 * Named by prefix rather than exactly: `@supabase/ssr` splits a session that
 * outgrows one cookie into `sb-<ref>-auth-token.0`, `.1` and so on, and
 * leaving a chunk behind would leave a half-session the next request tries to
 * parse. Cleared together whenever the cap ends a session, so the browser
 * arrives at `/login` genuinely signed out rather than being bounced there
 * again on the next navigation.
 */
const clearSessionCookies = (request: NextRequest, response: NextResponse) => {
  for (const cookie of request.cookies.getAll()) {
    if (cookie.name.startsWith('sb-') || cookie.name === SESSION_START_COOKIE) {
      response.cookies.set(cookie.name, '', { path: '/', maxAge: 0 });
    }
  }
};

const isPublic = (pathname: string) =>
  PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));

export async function middleware(request: NextRequest) {
  try {
    const { pathname, search } = request.nextUrl;
    const { response, accessToken: supabaseToken } = await updateSession(request);
    let accessToken = supabaseToken;
    /*
     * Desktop app only: with no usable Supabase session (no internet, so it could not be refreshed), a valid
     * offline session takes its place. Online, the Supabase session always wins, and on the website this
     * block never runs. The offline token is its own 4-hour cap, so the 2-hour cap below skips it.
     */
    let offline = false;
    if (DESKTOP) {
      const live = claimsFromToken(supabaseToken);
      const supabaseUsable = live !== null && (!live.exp || live.exp * 1000 > Date.now());
      const offlineToken = supabaseUsable ? null : validOfflineToken(request.cookies.get(OFFLINE_COOKIE)?.value);
      if (offlineToken) {
        accessToken = offlineToken;
        offline = true;
      }
    }
    const claims = claimsFromToken(accessToken);

    /*
     * The absolute session cap, checked before anything else looks at the
     * claims. Supabase would renew this token indefinitely, so the two-hour
     * expiry only bites if something insists on it — this is that something.
     * See `lib/session` for why the start is a cookie and why it is keyed on
     * the session id.
     *
     * It has to run ahead of the public-path branch below as well: a session
     * past its cap still decodes to perfectly good claims, and that branch
     * would bounce the user off `/login` and back to the dashboard they were
     * just thrown out of.
     */
    const started = parseSessionStart(request.cookies.get(SESSION_START_COOKIE)?.value);
    const capReached = !offline && claims !== null && isSessionStartValid(started, claims.sessionId) && isSessionOverAge(started);

    if (capReached) {
      const url = request.nextUrl.clone();
      url.pathname = '/login';
      url.search = `?reason=${SESSION_EXPIRED_REASON}`;
      const res = NextResponse.redirect(url);
      clearSessionCookies(request, res);
      return res;
    }

    /*
     * A live session with no usable start recorded — a sign-in from before
     * this existed, or a browser that dropped the cookie — has its clock
     * started here rather than being thrown out: arriving at work to a forced
     * logout because the app was deployed overnight is not an improvement.
     */
    if (claims?.sessionId && !isSessionStartValid(started, claims.sessionId)) {
      response.cookies.set(SESSION_START_COOKIE, formatSessionStart({ sessionId: claims.sessionId, startedAt: Date.now() }), {
        path: '/',
        maxAge: SESSION_MAX_AGE_SECONDS,
        sameSite: 'lax',
      });
    }

    const redirect = (to: string, keepNext = false) => {
      const url = request.nextUrl.clone();
      url.pathname = to;
      url.search = '';
      if (keepNext) url.searchParams.set('next', `${pathname}${search}`);
      // Carry the refreshed cookies onto the redirect, or the very next request
      // arrives with the stale token this middleware just replaced.
      const res = NextResponse.redirect(url);
      for (const cookie of response.cookies.getAll()) res.cookies.set(cookie);
      return res;
    };

    /*
     * /reset-password is deliberately reachable while signed in. Clicking a
     * recovery link signs the user in with a temporary session first, so treating
     * it as "already authenticated, go to the dashboard" would bounce them off
     * the page before they could set a new password.
     */
    if (isPublic(pathname)) {
      if (claims && pathname === '/login') return redirect(homeRouteFor(claims));
      return response;
    }

    if (!claims) return redirect('/login', true);

    const wantsPlatform = pathname === '/superadmin' || pathname.startsWith('/superadmin/');

    // Solar Operations routes are disabled across the system
    const isSolarRoute = ['/installations', '/monitoring', '/calculator'].some(
      (p) => pathname === p || pathname.startsWith(`${p}/`),
    );
    if (isSolarRoute) {
      return redirect('/dashboard');
    }

    if (wantsPlatform && !isSuperAdmin(claims)) {
      // A store user has no business on the platform portal. Sent to their own
      // dashboard rather than /login: they are signed in, just not for this.
      return redirect('/dashboard');
    }

    if (!wantsPlatform && isSuperAdmin(claims)) {
      /*
       * And the reverse. The platform owner has no tenant, so a store page would
       * have nothing to render and the API would refuse every request behind it.
       * Redirecting is clearer than showing a dashboard full of errors.
       */
      return redirect('/superadmin/dashboard');
    }

    // A tenant user whose store has been suspended keeps a valid token until it
    // expires. Stop them at the door rather than letting every panel fail.
    if (!isSuperAdmin(claims) && !['ACTIVE', 'UNKNOWN'].includes(claims.tenantStatus)) {
      const url = request.nextUrl.clone();
      url.pathname = '/login';
      url.search = `?reason=${claims.tenantStatus === 'SUSPENDED' ? 'suspended' : 'inactive'}`;
      const res = NextResponse.redirect(url);
      for (const cookie of response.cookies.getAll()) res.cookies.set(cookie);
      return res;
    }

    return response;
  } catch (err) {
    console.error('Middleware error caught:', err);
    return NextResponse.next({ request });
  }
}

export const config = {
  /*
   * Everything except:
   *  - /api/*      proxied to NestJS, which guards itself
   *  - _next/*     build output and HMR
   *  - static assets and metadata files
   */
  matcher: [
    '/((?!api|_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
