'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { supabaseBrowser } from '../lib/supabase/client';
import { claimsFromToken } from '../lib/claims';
import {
  SESSION_EXPIRED_REASON,
  SESSION_MAX_AGE_MS,
  isSessionOverAge,
  isSessionStartValid,
  readSessionStart,
  sessionExpiresAt,
  startSessionClock,
  clearSessionStart,
} from '../lib/session';

/**
 * Ends the session the moment its two hours are up.
 *
 * The middleware already turns an over-age session away, but it only runs on a
 * navigation — a tab left open on the dashboard would sit there indefinitely,
 * its data going stale behind a session the server has already stopped
 * honouring, until someone clicked something. This is the other half: a timer
 * set for the exact moment the cap is reached, which signs out and sends the
 * browser to `/login` on its own.
 *
 * It also re-checks when the tab is brought back to the foreground. Browsers
 * throttle or suspend timers in a background tab, so a laptop closed at lunch
 * and opened at three would otherwise come back to a live-looking page whose
 * session expired an hour ago.
 *
 * Signing out here rather than only redirecting matters: the middleware can
 * clear the cookies, but the Supabase client in this tab still holds the
 * session in memory and would write them straight back.
 */
export default function SessionGuard() {
  const router = useRouter();

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ended = false;

    const end = async () => {
      if (ended) return;
      ended = true;
      clearSessionStart();
      try {
        await supabaseBrowser().auth.signOut();
      } catch {
        /* Already signed out, or offline — the redirect below still applies. */
      }
      router.replace(`/login?reason=${SESSION_EXPIRED_REASON}`);
      router.refresh();
    };

    /** Re-arm against the recorded start; returns once the session is gone. */
    const check = async () => {
      if (ended) return;
      if (timer) clearTimeout(timer);

      const { data } = await supabaseBrowser().auth.getSession();
      const token = data.session?.access_token;
      if (!token) return; // Signed out already; nothing to police.

      const sessionId = claimsFromToken(token)?.sessionId ?? null;
      let start = readSessionStart();
      if (!isSessionStartValid(start, sessionId)) {
        // First sight of this sign-in in this browser (or a start left over
        // from a previous one). The clock begins now.
        start = startSessionClock(sessionId);
        if (!start) return;
      }

      if (isSessionOverAge(start)) {
        await end();
        return;
      }

      const expiresAt = sessionExpiresAt(start)!;
      // setTimeout takes a 32-bit delay, and the cap is well inside that, but
      // clamping keeps a corrupt cookie from scheduling a wake-up in 1970.
      const delay = Math.min(Math.max(expiresAt - Date.now(), 0), SESSION_MAX_AGE_MS);
      timer = setTimeout(() => void check(), delay + 250);
    };

    void check();

    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);

    // A sign-in in this tab starts a new clock; a sign-out stops this one.
    const { data: sub } = supabaseBrowser().auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        clearSessionStart();
        return;
      }
      if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') void check();
    });

    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      sub.subscription.unsubscribe();
    };
  }, [router]);

  return null;
}
