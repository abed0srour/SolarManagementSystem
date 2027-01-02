import { allowUnload } from './unsent-scans';
import { serverText } from './server-text';
import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { supabaseBrowser } from './supabase/client';
import { claimsFromToken } from './claims';
import {
  SESSION_EXPIRED_REASON,
  clearSessionStart,
  isSessionOverAge,
  isSessionStartValid,
  readSessionStart,
} from './session';
import { forgetUserData } from './cache';
import { DESKTOP, clearOfflineSession, isOfflineToken, readOfflineToken, renewOfflineIfNeeded } from './offline-session';
import { businessDay, businessTime } from './business-day';

export const api = axios.create({ baseURL: '/api' });

/**
 * Attach the Supabase access token to every call.
 *
 * `getSession()` is awaited rather than read from a cached variable because
 * Supabase refreshes the token on its own schedule; asking each time means a
 * request never goes out with a token that was rotated a moment ago. It reads
 * from memory in the common case, so this is not a network hop.
 */
api.interceptors.request.use(async (config) => {
  const { data } = await supabaseBrowser().auth.getSession();
  let token = data.session?.access_token;
  if (DESKTOP) {
    // No usable Supabase session (no internet): use the offline session, topping it up before it ends.
    const live = claimsFromToken(token);
    if (!(live && (!live.exp || live.exp * 1000 > Date.now()))) {
      const offline = readOfflineToken();
      if (offline) {
        void renewOfflineIfNeeded(offline);
        token = offline;
      }
    }
  }
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

/**
 * Whether the sign-in has outlived its two hours.
 *
 * Checked before spending a refresh on a 401: past the cap the session is
 * finished by policy, and renewing the token would hand back a working one
 * and undo the very thing the cap exists to do. See `lib/session`.
 */
async function sessionCapReached(): Promise<boolean> {
  const start = readSessionStart();
  if (!start) return false;
  const { data } = await supabaseBrowser().auth.getSession();
  const sessionId = claimsFromToken(data.session?.access_token)?.sessionId ?? null;
  return isSessionStartValid(start, sessionId) && isSessionOverAge(start);
}

/** Sign out and send the browser to the login page, saying why. */
async function endSession(reason?: string) {
  forgetUserData();
  clearSessionStart();
  clearOfflineSession();
  await supabaseBrowser().auth.signOut({ scope: 'local' }).catch(() => {});
  allowUnload();
  window.location.href = reason ? `/login?reason=${reason}` : '/login';
}

api.interceptors.response.use(
  (res) => {
    // Unwrap the backend's { success, data } envelope
    if (res.data && typeof res.data === 'object' && res.data.success === true && 'data' in res.data) {
      res.data = res.data.data;
    }
    return res;
  },
  async (err: AxiosError) => {
    // A refused download arrives as a file: read it, so the reason reaches the screen.
    const body = err.response?.data;
    if (body instanceof Blob && body.type.includes('json')) {
      err.response!.data = await body.text().then(JSON.parse).catch(() => body);
    }
    const original = err.config as InternalAxiosRequestConfig & { _retried?: boolean };
    if (typeof window !== 'undefined' && err.response?.status === 401 && original && !original._retried) {
      original._retried = true;
      // An offline session that the local backend no longer accepts (expired, account turned off, store changed)
      // cannot be refreshed: sign in again.
      if (DESKTOP && isOfflineToken(String(original.headers?.Authorization ?? '').slice(7))) {
        forgetUserData();
        clearOfflineSession();
        allowUnload();
        window.location.href = `/login?reason=${SESSION_EXPIRED_REASON}`;
        return Promise.reject(err);
      }
      /*
       * One retry against a freshly refreshed session.
       *
       * There is no hand-rolled refresh here any more — `refreshSession()` is
       * Supabase's, and it de-duplicates concurrent callers itself, which is
       * what the old `refreshing` promise existed to do. A 401 that survives
       * this is a real one: expired beyond recovery, deactivated account, or a
       * suspended store.
       *
       * Unless the session has simply run out its two hours, in which case
       * there is nothing to recover and refreshing would quietly extend a
       * session that is meant to be over.
       */
      if (await sessionCapReached()) {
        await endSession(SESSION_EXPIRED_REASON);
        return Promise.reject(err);
      }
      const { data } = await supabaseBrowser().auth.refreshSession();
      const token = data.session?.access_token;
      if (token) {
        original.headers.Authorization = `Bearer ${token}`;
        return api(original);
      }
      await endSession();
    }
    return Promise.reject(err);
  },
);

/** The record really does not exist, as opposed to the request having failed. */
export const isNotFound = (e: unknown): boolean => (e as any)?.response?.status === 404;

/** Extract a readable message from an API error. */
export function errMsg(e: unknown): string {
  const anyErr = e as any;
  const m = anyErr?.response?.data?.message;
  // The server answers in English; this shows it in the screen's language.
  if (Array.isArray(m)) return m.map(serverText).join('; ');
  return serverText(m ?? anyErr?.message ?? 'Something went wrong');
}

export function fmtMoney(n: unknown, currency = 'USD'): string {
  const v = Number(n ?? 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

export function fmtDate(d?: string | Date | null): string {
  if (!d) return '—';
  return businessDay(d);
}

export function fmtDateTime(d?: string | Date | null): string {
  if (!d) return '—';
  return `${businessDay(d)} ${businessTime(d)}`;
}

/** Download a file from an authenticated endpoint. */
export async function downloadFile(url: string, filename: string) {
  const res = await api.get(url, { responseType: 'blob' });
  const blobUrl = URL.createObjectURL(res.data);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(blobUrl);
}

/** Open and preview or print a PDF in a new tab from an authenticated endpoint. */
export async function openPdf(url: string) {
  const res = await api.get(url, { responseType: 'blob' });
  const blob = new Blob([res.data], { type: 'application/pdf' });
  const blobUrl = URL.createObjectURL(blob);
  const win = window.open(blobUrl, '_blank');
  if (!win) {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.src = blobUrl;
    document.body.appendChild(iframe);
    iframe.onload = () => {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    };
  }
}

/**
 * Fetch a PDF and send it straight to the print dialog, without leaving the
 * page or saving a file. Falls back to opening it in a tab if the browser
 * won't print from the hidden frame.
 */
export async function printPdf(url: string) {
  const res = await api.get(url, { responseType: 'blob' });
  const blobUrl = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  iframe.src = blobUrl;
  const cleanup = () => {
    setTimeout(() => {
      iframe.remove();
      URL.revokeObjectURL(blobUrl);
    }, 60_000);
  };
  iframe.onload = () => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } catch {
      window.open(blobUrl, '_blank');
    }
    cleanup();
  };
  document.body.appendChild(iframe);
}
