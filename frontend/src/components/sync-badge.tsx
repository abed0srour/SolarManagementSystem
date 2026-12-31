'use client';
import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { CheckCircle2, CircleAlert, CloudDownload, CloudOff, CloudUpload, RefreshCw, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api, errMsg } from '../lib/api';
import { Button } from './ui/button';
import { cn } from '../lib/utils';

type Auto = { state: 'idle' | 'waiting' | 'syncing'; lastAt: number | null; outcome: 'OK' | 'OFFLINE' | 'ERROR' | null; error: string | null };
type Status = { pending: number; parked: number; conflicts: number; snapshotComplete: boolean; expired?: boolean; deferred: number; auto: Auto; canSync: boolean };
type RunResult = { status: string; sent?: number; reason?: string; parked?: number; code?: string };
type BootstrapResult = { status: string; rows?: number; error?: string };

/** Why the cloud said no, in words. */
const REFUSALS: Record<string, string> = {
  SIGN_IN: 'errorSignIn',
  NOT_ALLOWED: 'errorNotAllowed',
  TOO_LARGE: 'errorTooLarge',
  SERVER_ERROR: 'errorServer',
  REFUSED: 'errorRefused',
};

/** How soon an idle desktop with unsent changes asks for another sync. Slower while the last try found no connection. */
const RETRY_MS = 20_000;
const RETRY_OFFLINE_MS = 60_000;
/** While online and idle, still look for changes made on the website. */
const PERIODIC_MS = 120_000;

type View = 'unknown' | 'waiting' | 'nothing' | 'conflict' | 'error' | 'empty' | 'downloading' | 'syncing' | 'offline' | 'pending' | 'synced';

/**
 * Sync state and a Sync button, for the desktop app only. The website never sets `window.desktop`, so
 * there this renders nothing and no request is made.
 *
 * It only ASKS for syncs (POST /sync/auto, on reconnect, on a slow timer, and when changes are waiting).
 * The desktop's own backend decides when one really runs: it waits out flapping connections, never runs
 * two at once, and folds triggers that arrive meanwhile into one follow-up.
 */
export default function SyncBadge() {
  const t = useTranslations('desktopSync');
  const [isDesktop, setIsDesktop] = useState(false);
  const [online, setOnline] = useState(true);
  // Null until the first answer: nothing may claim to be synced before it is known.
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const lastAsk = useRef(0);

  const canSync = useRef(false);

  const ask = useCallback(async () => {
    if (!canSync.current) return; // only an admin's sign-in can send work
    lastAsk.current = Date.now();
    try {
      await api.post('/sync/auto');
    } catch {
      /* local backend momentarily unavailable: the next tick asks again */
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const s = (await api.get<Status>('/sync/status')).data;
      setStatus(s);
      const first = !canSync.current && s.canSync;
      canSync.current = s.canSync;
      // Unsent changes and nothing running: ask again, unless something needs a person first.
      const gap = s.auto.outcome === 'OFFLINE' ? RETRY_OFFLINE_MS : RETRY_MS;
      if (navigator.onLine && (first || (s.pending > 0 && s.conflicts === 0 && s.auto.state === 'idle' && Date.now() - lastAsk.current > gap))) void ask();
    } catch {
      /* local backend momentarily unavailable: keep the last known numbers */
    }
  }, [ask]);

  useEffect(() => {
    const desktop = Boolean((window as unknown as { desktop?: { isDesktop?: boolean } }).desktop?.isDesktop);
    setIsDesktop(desktop);
    if (!desktop) return;
    setOnline(navigator.onLine);
    const on = () => {
      setOnline(true);
      void ask(); // back online: one trigger, however many times the connection flaps
    };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    void load(); // asks for a first sync once it knows this person may
    const poll = setInterval(load, 5000);
    const periodic = setInterval(() => navigator.onLine && void ask(), PERIODIC_MS);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      clearInterval(poll);
      clearInterval(periodic);
    };
  }, [load, ask]);

  if (!isDesktop) return null;

  const sync = async () => {
    setBusy(true);
    try {
      const r = (await api.post<RunResult>('/sync/run')).data;
      if (r.status === 'OK') toast.success(t('synced', { count: r.sent ?? 0 }));
      else if (r.status === 'NOTHING') toast.message(t('nothing'));
      else if (r.status === 'OFFLINE') toast.error(t('offlineError'));
      else if (r.status === 'SCHEMA_MISMATCH') toast.error(t('schemaMismatch'));
      else if (r.status === 'BLOCKED') toast.error(t('blocked', { count: r.parked ?? 0 }));
      else if (r.status === 'PARKED') toast.error(t('parked', { reason: r.reason ?? '' }));
      else if (r.status === 'REFUSED') toast.error(t(REFUSALS[r.code ?? ''] ?? 'errorRefused'));
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
      void load();
    }
  };

  /** The first copy of the store's data. Nothing else starts it, so without this the desktop stays empty. */
  const download = async () => {
    if (!window.confirm(t('downloadConfirm'))) return;
    setDownloading(true);
    try {
      const r = (await api.post<BootstrapResult>('/sync/bootstrap')).data;
      if (r.status === 'OK') {
        toast.success(t('downloaded', { count: r.rows ?? 0 }));
        window.location.reload(); // every screen was loaded while the database was empty
        return;
      }
      if (r.status === 'SCHEMA_MISMATCH') toast.error(t('schemaMismatch'));
      else if (r.status === 'UNSENT_CHANGES') toast.error(t('unsentChanges'));
      else toast.error(t('downloadFailed', { reason: r.error ?? r.status }));
    } catch (e) {
      toast.error(errMsg(e));
    }
    setDownloading(false);
    void load();
  };

  // The browser's "online" flag only says there is a network; a failed sync says the cloud is out of reach.
  const unreachable = !online || status?.auto.outcome === 'OFFLINE';
  const syncing = busy || status?.auto.state === 'syncing';
  const view: View = !status
    ? 'unknown'
    : !status.canSync
      ? status.pending > 0 || status.conflicts > 0 || !status.snapshotComplete
        ? 'waiting'
        : 'nothing'
      : downloading ? 'downloading' : status.conflicts > 0 ? 'conflict' : !status.snapshotComplete ? 'empty' : status.auto.outcome === 'ERROR' ? 'error' : syncing ? 'syncing' : unreachable ? 'offline' : status.pending > 0 ? 'pending' : 'synced';
  const pending = status?.pending ?? 0;
  const refusal = REFUSALS[status?.auto.error ?? ''];

  const tone: Record<View, string> = {
    unknown: 'border-border bg-muted text-muted-foreground',
    nothing: 'border-border bg-muted text-muted-foreground',
    waiting: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
    conflict: 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400',
    error: 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400',
    syncing: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400',
    downloading: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400',
    empty: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
    offline: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
    pending: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
    synced: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  };
  const icon: Record<View, ReactNode> = {
    unknown: <RefreshCw className="h-3.5 w-3.5" />,
    nothing: <CheckCircle2 className="h-3.5 w-3.5" />,
    waiting: <CloudUpload className="h-3.5 w-3.5" />,
    conflict: <TriangleAlert className="h-3.5 w-3.5" />,
    error: <CircleAlert className="h-3.5 w-3.5" />,
    syncing: <RefreshCw className="h-3.5 w-3.5 animate-spin" />,
    downloading: <RefreshCw className="h-3.5 w-3.5 animate-spin" />,
    empty: <CloudDownload className="h-3.5 w-3.5" />,
    offline: <CloudOff className="h-3.5 w-3.5" />,
    pending: <CloudUpload className="h-3.5 w-3.5" />,
    synced: <CheckCircle2 className="h-3.5 w-3.5" />,
  };
  const label: Record<View, string> = {
    unknown: t('checking'),
    nothing: t('nothingWaiting'),
    waiting: t('waitingAdmin'),
    conflict: t('needsAttention', { count: status?.conflicts ?? 0 }),
    error: t(refusal ?? 'syncError'),
    syncing: t('syncing'),
    downloading: t('downloading'),
    empty: t(status?.expired ? 'outOfDate' : 'noData'),
    offline: t('offline'),
    pending: t('online'),
    synced: t('upToDate'),
  };

  const pill = (
    <span title={view === 'error' && !refusal ? (status?.auto.error ?? undefined) : undefined} className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium', tone[view])}>
      {icon[view]}
      {label[view]}
      {pending > 0 && view !== 'conflict' && <span className="tabular-nums">· {t(view === 'offline' ? 'queued' : 'pending', { count: pending })}</span>}
      {status && status.deferred > 0 && view === 'synced' && <span className="tabular-nums">· {t('deferred', { count: status.deferred })}</span>}
    </span>
  );

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {view === 'conflict' ? (
        <Link href="/sync-conflicts" className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {pill}
        </Link>
      ) : (
        pill
      )}
      {view === 'empty' && (
        <Button size="sm" className="h-8" disabled={!online} onClick={download}>
          <CloudDownload className="h-3.5 w-3.5" />
          {t('download')}
        </Button>
      )}
      {status?.canSync && (pending > 0 || view === 'error') && view !== 'conflict' && view !== 'empty' && view !== 'downloading' && (
        <Button variant="outline" size="sm" className="h-8" disabled={!online || syncing} onClick={sync}>
          <RefreshCw className={cn('h-3.5 w-3.5', syncing && 'animate-spin')} />
          {t('sync')}
        </Button>
      )}
    </div>
  );
}
