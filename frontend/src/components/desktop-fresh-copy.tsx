'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CloudDownload, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, errMsg } from '../lib/api';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';

/** Replaces this PC's copy of the store with the website's. The backend refuses while work is waiting to be sent. */
export default function DesktopFreshCopy() {
  const t = useTranslations('desktopSync');
  const [allowed, setAllowed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .get<{ canSync: boolean }>('/sync/status')
      .then((r) => setAllowed(r.data.canSync))
      .catch(() => undefined);
  }, []);

  if (!allowed) return null;

  const download = async () => {
    if (!window.confirm(t('freshCopyConfirm'))) return;
    setBusy(true);
    try {
      const r = (await api.post<{ status: string; rows?: number; error?: string }>('/sync/bootstrap')).data;
      if (r.status === 'OK') {
        toast.success(t('downloaded', { count: r.rows ?? 0 }));
        window.location.reload();
        return;
      }
      if (r.status === 'SCHEMA_MISMATCH') toast.error(t('schemaMismatch'));
      else if (r.status === 'UNSENT_CHANGES') toast.error(t('unsentChanges'));
      else toast.error(t('downloadFailed', { reason: r.error ?? r.status }));
    } catch (e) {
      toast.error(errMsg(e));
    }
    setBusy(false);
  };

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="text-base">{t('freshCopy')}</CardTitle>
        <CardDescription>{t('freshCopyHint')}</CardDescription>
      </CardHeader>
      <CardContent>
        <Button variant="outline" disabled={busy} onClick={() => void download()}>
          {busy ? <Loader2 className="animate-spin" /> : <CloudDownload />} {busy ? t('downloading') : t('freshCopy')}
        </Button>
      </CardContent>
    </Card>
  );
}
