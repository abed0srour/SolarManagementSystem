'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Download, Loader2, RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';

type UpdateInfo = {
  current: string;
  status: 'off' | 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'error';
  version?: string;
  percent?: number;
};

type Bridge = {
  state: () => Promise<UpdateInfo>;
  check: () => Promise<UpdateInfo>;
  download: () => Promise<UpdateInfo>;
  install: () => Promise<void>;
  onState: (cb: (s: UpdateInfo) => void) => () => void;
};

/** The desktop app's update calls; undefined on the website. */
export const desktopUpdates = (): Bridge | undefined =>
  typeof window === 'undefined' ? undefined : (window as unknown as { desktop?: { updates?: Bridge } }).desktop?.updates;

export default function DesktopUpdates() {
  const t = useTranslations();
  const [info, setInfo] = useState<UpdateInfo | null>(null);

  useEffect(() => {
    const bridge = desktopUpdates();
    if (!bridge) return;
    const stop = bridge.onState(setInfo);
    void bridge.state().then(setInfo);
    return stop;
  }, []);

  if (!info) return null;
  const { status, version, percent } = info;
  const message = {
    off: t('updates.off'),
    idle: '',
    checking: t('updates.checking'),
    'up-to-date': t('updates.upToDate'),
    available: t('updates.available', { version: version ?? '' }),
    downloading: t('updates.downloading', { version: version ?? '', percent: percent ?? 0 }),
    ready: t('updates.ready', { version: version ?? '' }),
    error: t('updates.error'),
  }[status];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('updates.title')}</CardTitle>
        <CardDescription>{t('updates.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between text-sm">
          <span className="text-muted-foreground">{t('updates.current')}</span>
          <span className="font-mono font-medium" dir="ltr">{info.current}</span>
        </div>
        <p className="text-sm" role="status">{message}</p>
        {status === 'downloading' && (
          <div className="h-2 overflow-hidden rounded bg-muted">
            <div className="h-full bg-primary transition-all" style={{ width: `${percent ?? 0}%` }} />
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {status === 'available' && (
            <Button onClick={() => void desktopUpdates()?.download().then(setInfo)}>
              <Download /> {t('updates.download')}
            </Button>
          )}
          {status === 'ready' && (
            <Button onClick={() => void desktopUpdates()?.install()}>
              <RotateCcw /> {t('updates.install')}
            </Button>
          )}
          {!['off', 'downloading', 'ready'].includes(status) && (
            <Button variant="outline" disabled={status === 'checking'} onClick={() => void desktopUpdates()?.check().then(setInfo)}>
              {status === 'checking' ? <Loader2 className="animate-spin" /> : <RefreshCw />} {t('updates.check')}
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{t('updates.safe')}</p>
      </CardContent>
    </Card>
  );
}
