'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { GitMerge, RefreshCw, RotateCcw, CloudDownload } from 'lucide-react';
import { toast } from 'sonner';
import PageHeader from '../../../components/page-header';
import ConfirmDialog from '../../../components/confirm-dialog';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { api, errMsg, fmtDateTime } from '../../../lib/api';
import { cn } from '../../../lib/utils';

type Kind = 'CONFLICT' | 'INVARIANT' | 'CASCADE_LOSS' | 'DB_ERROR' | 'OTHER';
interface Field {
  column: string;
  base: unknown;
  mine: unknown;
  cloud?: unknown;
  changedByMe: boolean;
  changedInCloud: boolean;
}
interface Change {
  seq: number;
  table: string;
  op: 'INSERT' | 'UPDATE' | 'DELETE';
  rowId: string;
  refused: boolean;
  /** undefined: the cloud could not be reached. null: the row is gone from the cloud. */
  cloudRow?: Record<string, unknown> | null;
  fields: Field[];
}
interface Conflict {
  id: string;
  kind: Kind;
  code: string;
  reason: string;
  since: string;
  cloudChecked: boolean;
  changes: Change[];
  later: { changes: number; tables: string[] };
}

const show = (v: unknown) => (v === null || v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v));

/** What the desktop changed, what the cloud now holds, and what to do about it. */
export default function SyncConflictsPage() {
  const t = useTranslations('syncConflicts');
  const [desktop, setDesktop] = useState<boolean | null>(null);
  const [items, setItems] = useState<Conflict[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Conflict | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await api.get<Conflict[]>('/sync/conflicts')).data);
      setError(null);
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);

  useEffect(() => {
    const isDesktop = Boolean((window as unknown as { desktop?: { isDesktop?: boolean } }).desktop?.isDesktop);
    setDesktop(isDesktop);
    if (isDesktop) void load();
  }, [load]);

  const act = async (c: Conflict, action: 'retry' | 'keep-cloud') => {
    setWorking(c.id);
    try {
      // The dialog listed the later work, so confirming agrees to discard it too.
      await api.post(`/sync/conflicts/${c.id}/${action}`, action === 'keep-cloud' ? { later: c.later.changes > 0 } : undefined);
      toast.success(t(action === 'retry' ? 'retried' : 'kept'));
      void api.post('/sync/auto').catch(() => undefined);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setWorking(null);
      void load();
    }
  };

  if (desktop === false) {
    return (
      <div className="space-y-4">
        <PageHeader icon={GitMerge} title={t('title')} />
        <p className="text-sm text-muted-foreground">{t('desktopOnly')}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        icon={GitMerge}
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="h-3.5 w-3.5" />
            {t('refresh')}
          </Button>
        }
      />
      {error && <p className="text-sm text-destructive">{error}</p>}
      {items && items.length === 0 && <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">{t('empty')}</p>}

      {items?.map((c) => (
        <Card key={c.id}>
          <CardHeader className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="text-base">{t(`kind.${c.kind}`)}</CardTitle>
              <Badge variant={c.kind === 'CONFLICT' ? 'warning' : 'destructive'}>{c.code}</Badge>
              <span className="text-xs text-muted-foreground">{fmtDateTime(c.since)}</span>
              <div className="ms-auto flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" disabled={working === c.id} onClick={() => void act(c, 'retry')}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  {t('retry')}
                </Button>
                <Button size="sm" disabled={working === c.id || !c.cloudChecked} onClick={() => setConfirm(c)}>
                  <CloudDownload className="h-3.5 w-3.5" />
                  {t('keepCloud')}
                </Button>
              </div>
            </div>
            <p className="text-sm text-muted-foreground">{t(`kindHint.${c.kind}`)}</p>
            <p dir="ltr" className="break-words font-mono text-xs text-muted-foreground">{c.reason}</p>
            {!c.cloudChecked && <p className="text-sm text-amber-700 dark:text-amber-400">{t('cloudUnavailable')}</p>}
          </CardHeader>
          <CardContent className="space-y-4">
            {c.changes.map((ch) => (
              <div key={ch.seq} className={cn('rounded-lg border p-3', ch.refused && 'border-red-500/40')}>
                <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
                  <Badge variant="outline">{t(`op.${ch.op}`)}</Badge>
                  <span className="font-medium">{ch.table}</span>
                  <span dir="ltr" className="font-mono text-xs text-muted-foreground">{ch.rowId}</span>
                  {ch.refused && <Badge variant="destructive">{t('refused')}</Badge>}
                  {ch.cloudRow === null && <Badge variant="muted">{t('goneFromCloud')}</Badge>}
                </div>
                {ch.fields.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('noDifference')}</p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('field')}</TableHead>
                        <TableHead>{t('base')}</TableHead>
                        <TableHead>{t('mine')}</TableHead>
                        <TableHead>{t('cloud')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {ch.fields.map((f) => (
                        <TableRow key={f.column}>
                          <TableCell dir="ltr" className="font-mono text-xs">{f.column}</TableCell>
                          <TableCell dir="auto" className="max-w-56 whitespace-normal break-words text-muted-foreground">{show(f.base)}</TableCell>
                          <TableCell dir="auto" className={cn('max-w-56 whitespace-normal break-words', f.changedByMe && 'bg-sky-500/10 font-medium')}>{show(f.mine)}</TableCell>
                          <TableCell dir="auto" className={cn('max-w-56 whitespace-normal break-words', f.changedInCloud && 'bg-amber-500/10 font-medium')}>
                            {f.cloud === undefined ? t('unknown') : show(f.cloud)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      ))}

      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(v) => !v && setConfirm(null)}
        title={t('keepCloudTitle')}
        description={[
          t('keepCloudHint', { count: confirm?.changes.length ?? 0 }),
          ...(confirm?.later.changes ? [t('keepCloudLater', { count: confirm.later.changes, tables: confirm.later.tables.join(', ') })] : []),
        ].join(' ')}
        onConfirm={async () => {
          const c = confirm;
          setConfirm(null);
          if (c) await act(c, 'keep-cloud');
        }}
      />
    </div>
  );
}
