'use client';
import { useCallback, useEffect, useState, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Calculator, Plus, Trash2 } from 'lucide-react';
import { api, errMsg, fmtMoney } from '../../../lib/api';
import { sendOnce } from '../../../lib/pay-once';
import { todayIso } from '../../../lib/business-day';
import PageHeader from '../../../components/page-header';
import LoadError from '../../../components/load-error';
import Field from '../../../components/form-field';
import { Button } from '../../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Input } from '../../../components/ui/input';
import { FormattedNumberInput } from '../../../components/ui/formatted-number-input';
import { Select } from '../../../components/ui/select';
import { Skeleton } from '../../../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { openOnEnter } from '../../../lib/open-on-enter';

const cents = (n: number) => Math.round(n * 100) / 100;
const EMPTY_MOVE = { direction: 'OUT', amount: '', note: '' };

/** Over or short, coloured; nothing to say when they match. */
function Gap({ value }: { value: number }) {
  const t = useTranslations('dayClose');
  if (!value) return <span className="text-green-600 dark:text-green-400">{t('matches')}</span>;
  return (
    <span className="text-destructive">
      {t(value > 0 ? 'over' : 'short', { amount: fmtMoney(Math.abs(value)) })}
    </span>
  );
}

export default function DayClosePage() {
  const t = useTranslations();
  const [day, setDay] = useState(todayIso);
  const [data, setData] = useState<any>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [form, setForm] = useState({ opening: '', counted: '', note: '' });
  const [move, setMove] = useState(EMPTY_MOVE);
  const [busy, setBusy] = useState(false);

  // A slow reply for a day no longer shown must not fill the form for this one.
  const wanted = useRef(day);
  wanted.current = day;
  const load = useCallback(
    () => {
      setLoadError(null);
      return api
        .get('/day-close', { params: { day } })
        .then((r) => wanted.current === day && setData(r.data))
        .catch((e) => wanted.current === day && setLoadError(e));
    },
    [day],
  );
  useEffect(() => {
    setData(null);
    void load();
  }, [load]);

  // Filled when a day is opened; adding a cash movement must not wipe what was typed.
  const loaded = data?.day;
  useEffect(() => {
    if (!data) return;
    setForm({
      opening: String(data.close?.openingCash ?? data.carried ?? ''),
      counted: String(data.close?.countedCash ?? ''),
      note: data.close?.note ?? '',
    });
  }, [loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (action: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    try {
      await action();
      toast.success(t('common.saved'));
      after?.();
      await load();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(() =>
      api.post('/day-close', {
        day,
        openingCash: Number(form.opening) || 0,
        countedCash: Number(form.counted) || 0,
        note: form.note || undefined,
      }),
    );

  const amount = Number(move.amount) || 0;
  const addMovement = () => {
    const signed = move.direction === 'IN' ? amount : -amount;
    void run(
      () =>
        sendOnce(`cash:${day}:${signed}:${move.note}`, (requestId) =>
          api.post('/day-close/movements', { requestId, day, amount: signed, note: move.note || undefined }),
        ),
      () => setMove(EMPTY_MOVE),
    );
  };

  const opening = Number(form.opening) || 0;
  const expected = data ? cents(opening + data.cashIn - data.cashOut) : 0;
  const changed = data?.close
    && (cents(data.cashIn - Number(data.close.cashIn)) !== 0 || cents(data.cashOut - Number(data.close.cashOut)) !== 0);

  const Figure = ({ label, value }: { label: string; value: string }) => (
    <div className="flex justify-between gap-3 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums">{value}</span>
    </div>
  );

  return (
    <div className="space-y-4">
      <PageHeader
        icon={Calculator}
        title={t('dayClose.title')}
        subtitle={t('subtitles.dayClose')}
        actions={<Input type="date" max={todayIso()} value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />}
      />

      {!!loadError && <LoadError error={loadError} onRetry={load} />}
      {!data && !loadError && <Skeleton className="h-72" />}

      {data && (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-base">{t('dayClose.count')}</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                <Field
                  label={t('dayClose.opening')}
                  hint={data.carried == null ? undefined : t('dayClose.carried', { amount: fmtMoney(data.carried) })}
                >
                  <FormattedNumberInput placeholder="0.00" value={form.opening} onChange={(e) => setForm({ ...form, opening: e.target.value })} />
                </Field>
                {data.carried != null && form.opening !== '' && cents(opening - data.carried) !== 0 && (
                  <p className="text-sm">{t('dayClose.sinceLast')}: <Gap value={cents(opening - data.carried)} /></p>
                )}
                <Figure label={t('dayClose.cashIn')} value={`+${fmtMoney(data.cashIn)}`} />
                <Figure label={t('dayClose.cashOut')} value={`−${fmtMoney(data.cashOut)}`} />
                <div className="border-t pt-2"><Figure label={t('dayClose.expected')} value={fmtMoney(expected)} /></div>
                <Field label={t('dayClose.counted')}>
                  <FormattedNumberInput placeholder="0.00" value={form.counted} onChange={(e) => setForm({ ...form, counted: e.target.value })} />
                </Field>
                {form.counted !== '' && (
                  <p className="text-sm font-semibold">{t('dayClose.difference')}: <Gap value={cents(Number(form.counted) - expected)} /></p>
                )}
                <Field label={t('common.notes')}>
                  <Input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
                </Field>
                {changed && <p className="text-sm text-amber-600 dark:text-amber-400">{t('dayClose.changedAfter')}</p>}
                <Button disabled={busy || form.opening === '' || form.counted === ''} onClick={save}>
                  {t(data.close ? 'dayClose.update' : 'dayClose.close')}
                </Button>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-base">{t('dayClose.movements')}</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-muted-foreground">{t('dayClose.movementsHint')}</p>
                {data.movements.map((m: any) => (
                  <div key={m.id} className="flex items-center gap-3 text-sm">
                    <span className="min-w-0 flex-1 break-words">{m.note || t(Number(m.amount) > 0 ? 'dayClose.putIn' : 'dayClose.takenOut')}</span>
                    <span className="font-medium tabular-nums">{Number(m.amount) > 0 ? '+' : ''}{fmtMoney(m.amount)}</span>
                    <Button
                      variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      title={t('common.delete')} disabled={busy}
                      onClick={() => run(() => api.delete(`/day-close/movements/${m.id}`))}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
                <Select value={move.direction} onChange={(e) => setMove({ ...move, direction: e.target.value })}>
                  <option value="OUT">{t('dayClose.takenOut')}</option>
                  <option value="IN">{t('dayClose.putIn')}</option>
                </Select>
                <FormattedNumberInput placeholder="0.00" value={move.amount} onChange={(e) => setMove({ ...move, amount: e.target.value })} />
                <Input placeholder={t('dayClose.reason')} value={move.note} onChange={(e) => setMove({ ...move, note: e.target.value })} />
                <Button variant="outline" disabled={busy || amount <= 0} onClick={addMovement}>
                  <Plus /> {t('dayClose.addMovement')}
                </Button>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">{t('dayClose.history')}</CardTitle></CardHeader>
            <CardContent className="overflow-x-auto">
              {data.history.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted-foreground">{t('common.noRecords')}</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      {['date', 'opening', 'cashIn', 'cashOut', 'expected', 'counted', 'difference'].map((k) => (
                        <TableHead key={k}>{t(`dayClose.${k}`)}</TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.history.map((c: any) => {
                      const due = cents(Number(c.openingCash) + Number(c.cashIn) - Number(c.cashOut));
                      return (
                        <TableRow key={c.id} className="cursor-pointer" onClick={() => setDay(c.day)} {...openOnEnter(() => setDay(c.day))}>
                          <TableCell>{c.day}</TableCell>
                          {[c.openingCash, c.cashIn, c.cashOut, due, c.countedCash].map((v, i) => (
                            <TableCell key={i} className="tabular-nums">{fmtMoney(v)}</TableCell>
                          ))}
                          <TableCell className="tabular-nums"><Gap value={cents(Number(c.countedCash) - due)} /></TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
