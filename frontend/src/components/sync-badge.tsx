'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CloudOff, CloudUpload, RefreshCw, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api, errMsg } from '../lib/api';
import { Button } from './ui/button';
import { cn } from '../lib/utils';

type Status = { pending: number; parked: number };
type RunResult = { status: string; sent?: number; reason?: string; parked?: number };

/**
 * Online/offline state, unsynced-change count and a Sync button, for the desktop
 * app only. The website never sets `window.desktop`, so there this renders
 * nothing and no request is made.
 */
export default function SyncBadge() {
  const t = useTranslations('desktopSync');
  const [isDesktop, setIsDesktop] = useState(false);
  const [online, setOnline] = useState(true);
  const [status, setStatus] = useState<Status>({ pending: 0, parked: 0 });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus((await api.get<Status>('/sync/status')).data);
    } catch {
      /* local backend momentarily unavailable: keep the last known numbers */
    }
  }, []);

  useEffect(() => {
    const desktop = Boolean((window as unknown as { desktop?: { isDesktop?: boolean } }).desktop?.isDesktop);
    setIsDesktop(desktop);
    if (!desktop) return;
    setOnline(navigator.onLine);
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      clearInterval(timer);
    };
  }, [load]);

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
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
      void load();
    }
  };

  const needsAttention = status.parked > 0;
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <span
        className={cn(
          'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium',
          !online && 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
          online && 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
          needsAttention && 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400',
        )}
      >
        {needsAttention ? <TriangleAlert className="h-3.5 w-3.5" /> : online ? <CloudUpload className="h-3.5 w-3.5" /> : <CloudOff className="h-3.5 w-3.5" />}
        {needsAttention ? t('needsAttention', { count: status.parked }) : online ? t('online') : t('offline')}
        {status.pending > 0 && <span className="tabular-nums">· {t('pending', { count: status.pending })}</span>}
      </span>
      {status.pending > 0 && (
        <Button variant="outline" size="sm" className="h-8" disabled={!online || busy} onClick={sync}>
          <RefreshCw className={cn('h-3.5 w-3.5', busy && 'animate-spin')} />
          {t('sync')}
        </Button>
      )}
    </div>
  );
}
