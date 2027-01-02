'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLatest } from '../../../../lib/use-latest';
import { useParams, useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  ArrowDownLeft, ArrowUpRight, BadgeDollarSign, CheckCircle2, Clock, FileText, Mail, MapPin,
  PackageCheck, Phone, ShoppingBag, StickyNote, Truck, Undo2,
} from 'lucide-react';
import { api, errMsg, isNotFound, fmtDate, fmtDateTime, fmtMoney } from '../../../../lib/api';
import { cn } from '../../../../lib/utils';
import PageHeader from '../../../../components/page-header';
import StatusChip from '../../../../components/status-chip';
import EntityLink, { linkTo } from '../../../../components/entity-link';
import DateRangeFilter, { EMPTY_RANGE, DateRangeValue, isRangeSet, rangeParams } from '../../../../components/date-range-filter';
import { Badge } from '../../../../components/ui/badge';
import { Button } from '../../../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../../../components/ui/card';
import { Skeleton } from '../../../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../../components/ui/tabs';
import { Pager, usePaged } from '../../../../components/ui/pager';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../../components/ui/table';
import LoadError from '../../../../components/load-error';

/**
 * Everything about one supplier on a page of its own.
 *
 * The question this page exists to answer is "where do we stand with them",
 * and that is not one number. It is what we have bought, what went back, what
 * we have actually paid, what is still owed — and, when those do not agree
 * with someone's memory, the sequence of events that got there. So the
 * headline is an account, each tab is one kind of document with its own state
 * spelled out, and the Activity tab is all of it in one chronological list.
 *
 * The date filter scopes the history, never the account. A balance is a
 * balance: showing "owed: 0" because the only unpaid order falls outside the
 * chosen month would be worse than showing nothing.
 */
export default function SupplierDetailPage() {
  const t = useTranslations();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const [supplier, setSupplier] = useState<any>(null);
  const [missing, setMissing] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [range, setRange] = useState<DateRangeValue>(EMPTY_RANGE);

  const claim = useLatest();

  const load = useCallback(() => {
    setLoadError(null);
    const isLatest = claim();
    api
      .get(`/suppliers/${params.id}`, { params: rangeParams(range) })
      .then((r) => isLatest() && setSupplier(r.data))
      .catch((e) => {
        if (!isLatest()) return;
        if (isNotFound(e)) setMissing(true);
        else setLoadError(e);
        toast.error(errMsg(e));
      });
  }, [params.id, range, claim]);
  useEffect(load, [load]);

  const purchaseOrders: any[] = useMemo(() => supplier?.purchaseOrders ?? [], [supplier]);
  const invoices: any[] = supplier?.invoices ?? [];
  const payments: any[] = supplier?.payments ?? [];
  const returns: any[] = supplier?.supplierReturns ?? [];
  const priceList: any[] = supplier?.products ?? [];
  const activity: any[] = supplier?.activity ?? [];
  /** True counts behind each list; the arrays above stop at the server's window. */
  const totals = supplier?.totals ?? {};

  // Also when a change of period fails: the figures on screen belong to the previous one.
  if (loadError) return <LoadError error={loadError} onRetry={load} />;

  if (missing) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">{t('common.noRecords')}</p>
        <Button variant="outline" onClick={() => router.push('/suppliers')}>{t('nav.suppliers')}</Button>
      </div>
    );
  }

  if (!supplier) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-16 w-full" />
        <div className="grid gap-4 md:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-24" />)}
        </div>
        <Skeleton className="h-72" />
      </div>
    );
  }

  const Row = ({ icon: Icon, label, value }: { icon: any; label: string; value: React.ReactNode }) =>
    value ? (
      <div className="flex items-start gap-2 text-sm">
        <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="text-muted-foreground">{label}:</span>
        <span className="min-w-0 break-words font-medium">{value}</span>
      </div>
    ) : null;

  const settled = Boolean(supplier.settled);
  const credit = Number(supplier.supplierCredit ?? 0);
  const outstanding = Number(supplier.outstandingPayable ?? 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeader
          icon={Truck}
          title={supplier.name}
          subtitle={[supplier.phone, supplier.email].filter(Boolean).join(' · ') || undefined}
        />
        <DateRangeFilter value={range} onChange={setRange} />
      </div>

      <div className="flex flex-wrap gap-2">
        {supplier.deletedAt && <Badge variant="destructive">{t('common.archive')}</Badge>}
        {/*
          The one-line answer to "do we owe them anything". Worth stating
          outright rather than leaving someone to compare two figures: a
          settled account used to be indistinguishable from an unsettled one
          without doing the arithmetic yourself.
        */}
        {/*
          Owed and credit are independent, so both can be true at once — an
          unpaid order alongside another that was overpaid. Rendered as two
          badges rather than a choice between them, because picking one would
          be exactly the hiding this page exists to undo.
        */}
        {settled ? (
          <Badge className="gap-1 border-green-500/30 bg-green-500/15 text-green-700 dark:text-green-400" variant="outline">
            <CheckCircle2 className="h-3.5 w-3.5" /> {t('suppliers.fullySettled')}
          </Badge>
        ) : (
          <Badge className="border-amber-500/30 bg-amber-500/15 text-amber-700 dark:text-amber-400" variant="outline">
            {t('suppliers.owed', { amount: fmtMoney(outstanding) })}
          </Badge>
        )}
        {credit > 0 && (
          <Badge className="border-sky-500/30 bg-sky-500/15 text-sky-700 dark:text-sky-400" variant="outline">
            {t('suppliers.creditHeld', { amount: fmtMoney(credit) })}
          </Badge>
        )}
      </div>

      {/*
        The account. Always the whole relationship, whatever the filter says.

        Payable is summed and clamped per order, so it always equals the
        Purchase Orders list's own remaining column — that agreement is the
        point, and netting credit into it is what broke it before. Credit is
        therefore its own tile, shown only when there is any, rather than a
        figure the payable quietly absorbs.
      */}
      <div className={cn('grid grid-cols-2 gap-4', credit > 0 ? 'lg:grid-cols-6' : 'lg:grid-cols-5')}>
        <Stat label={t('suppliers.totalPurchased')} value={fmtMoney(supplier.totalPurchased ?? 0)} />
        <Stat
          label={t('suppliers.totalReturned')}
          value={fmtMoney(supplier.totalReturned ?? 0)}
          tone={Number(supplier.totalReturned) > 0 ? 'muted' : undefined}
        />
        <Stat label={t('suppliers.netBilled')} value={fmtMoney(supplier.totalBilled ?? 0)} />
        <Stat label={t('orders.paid')} value={fmtMoney(supplier.totalPaid ?? 0)} tone="good" />
        <Stat
          label={t('suppliers.payable')}
          value={fmtMoney(outstanding)}
          tone={outstanding > 0 ? 'warn' : 'good'}
        />
        {credit > 0 && (
          <Stat label={t('suppliers.creditBalance')} value={fmtMoney(credit)} tone="info" />
        )}
      </div>

      {/* What the chosen window itself came to, kept visually apart from the
          lifetime account above so the two can never be read as one set. */}
      {isRangeSet(range) && supplier.period && (
        <Card className="border-primary/30 bg-primary/5">
          <CardContent className="flex flex-wrap items-center gap-x-8 gap-y-2 p-4">
            <div>
              <div className="text-xs text-muted-foreground">{t('dateRange.inPeriod')}</div>
              <div className="text-lg font-semibold tabular-nums">{fmtMoney(supplier.period.purchased)}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('orders.paid')}</div>
              <div className="text-lg font-semibold tabular-nums text-green-600 dark:text-green-400">
                {fmtMoney(supplier.period.paid)}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('suppliers.returns')}</div>
              <div className="text-lg font-semibold tabular-nums">{fmtMoney(supplier.period.returned)}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('nav.purchaseOrders')}</div>
              <div className="text-lg font-semibold tabular-nums">{supplier.period.orderCount}</div>
            </div>
          </CardContent>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">{t('common.details')}</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            <Row icon={Phone} label={t('common.phone')} value={supplier.phone} />
            <Row icon={Mail} label={t('common.email')} value={supplier.email} />
            <Row icon={MapPin} label={t('common.address')} value={supplier.address} />
            <Row icon={BadgeDollarSign} label={t('suppliers.taxId')} value={supplier.taxId} />
            <Row icon={Clock} label={t('suppliers.leadTime')} value={supplier.leadTimeDays ?? undefined} />
            <Row icon={StickyNote} label={t('common.notes')} value={supplier.notes} />
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardContent className="p-4">
            <Tabs defaultValue="activity">
              {/* Counts are the true totals, not the length of what was sent —
                  a tab reading "(200)" on a supplier with 1,200 payments is a
                  lie the pager underneath would then contradict. */}
              <TabsList className="flex-wrap">
                <TabsTrigger value="activity">{t('suppliers.activity')} ({totals.activity ?? activity.length})</TabsTrigger>
                <TabsTrigger value="orders">{t('nav.purchaseOrders')} ({totals.purchaseOrders ?? purchaseOrders.length})</TabsTrigger>
                <TabsTrigger value="payments">{t('nav.payments')} ({totals.payments ?? payments.length})</TabsTrigger>
                <TabsTrigger value="returns">{t('suppliers.returns')} ({totals.supplierReturns ?? returns.length})</TabsTrigger>
                <TabsTrigger value="invoices">{t('nav.invoices')} ({totals.invoices ?? invoices.length})</TabsTrigger>
                <TabsTrigger value="prices">{t('suppliers.priceList')} ({priceList.length})</TabsTrigger>
              </TabsList>

              <TabsContent value="activity">
                <ActivityLog entries={activity} available={totals.activity} />
              </TabsContent>

              <TabsContent value="orders">
                <MiniTable
                  cols={[t('quotations.number'), t('common.date'), t('common.status'), t('orders.paymentStatus'), t('common.total'), t('orders.remaining')]}
                  rows={purchaseOrders}
                  available={totals.purchaseOrders}
                  empty={t('common.noRecords')}
                  render={(o) => [
                    <EntityLink key="n" href={linkTo.purchaseOrder(o.id)} mono>{o.number}</EntityLink>,
                    fmtDate(o.createdAt),
                    <span key="s" className="flex flex-wrap items-center gap-1">
                      <StatusChip status={o.status} />
                      {/* A return is the usual explanation for a bill that no
                          longer matches the order total, so it is said here
                          rather than left to be found on the returns tab. */}
                      {Number(o.returnedAmount) > 0 && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          −{fmtMoney(o.returnedAmount, o.currency)}
                        </span>
                      )}
                    </span>,
                    <StatusChip key="p" status={o.paymentStatus} />,
                    <span key="t" className="tabular-nums">{fmtMoney(o.total, o.currency)}</span>,
                    <span key="r" className="flex flex-col items-end leading-tight">
                      <span
                        className={cn(
                          'tabular-nums',
                          o.fullyPaid ? 'text-muted-foreground' : 'font-medium text-amber-600 dark:text-amber-400',
                        )}
                      >
                        {fmtMoney(o.remainingAmount, o.currency)}
                      </span>
                      {/* Money paid past what this order bills. The account
                          nets it off elsewhere, so without saying it here the
                          supplier's balance would be lower than these rows
                          add up to, for no reason anyone could see. */}
                      {Number(o.overpaidAmount) > 0 && (
                        <span className="text-xs tabular-nums text-sky-600 dark:text-sky-400" title={t('suppliers.overpaidHint')}>
                          +{fmtMoney(o.overpaidAmount, o.currency)} {t('suppliers.overpaid')}
                        </span>
                      )}
                    </span>,
                  ]}
                />
              </TabsContent>

              <TabsContent value="payments">
                <MiniTable
                  cols={[t('quotations.number'), t('common.date'), t('common.method'), t('common.order'), t('common.amount')]}
                  rows={payments}
                  available={totals.payments}
                  empty={t('common.noRecords')}
                  render={(p) => [
                    <span key="n" className="font-mono text-xs">{p.number}</span>,
                    fmtDate(p.paymentDate),
                    t(`payments.${p.method}`),
                    p.purchaseOrder ? (
                      <EntityLink key="o" href={linkTo.purchaseOrder(p.purchaseOrder.id)} mono>{p.purchaseOrder.number}</EntityLink>
                    ) : (
                      // A payment with no order behind it is a deposit or a
                      // lump settlement. It still moves the balance, which is
                      // exactly what used to be missed.
                      <span key="o" className="text-xs text-muted-foreground">{t('suppliers.onAccount')}</span>
                    ),
                    <span
                      key="a"
                      className={cn(
                        'flex items-center justify-end gap-1 tabular-nums',
                        p.direction === 'OUTGOING' ? 'text-amber-600 dark:text-amber-400' : 'text-green-600 dark:text-green-400',
                      )}
                    >
                      {p.direction === 'OUTGOING' ? <ArrowUpRight className="h-3.5 w-3.5" /> : <ArrowDownLeft className="h-3.5 w-3.5" />}
                      {fmtMoney(p.amount, p.currency)}
                    </span>,
                  ]}
                />
              </TabsContent>

              <TabsContent value="returns">
                <MiniTable
                  cols={[t('quotations.number'), t('common.date'), t('common.order'), t('purchaseReturns.refundMethod'), t('common.status'), t('common.amount')]}
                  rows={returns}
                  available={totals.supplierReturns}
                  empty={t('common.noRecords')}
                  render={(r) => [
                    <span key="n" className="font-mono text-xs">{r.number}</span>,
                    fmtDate(r.createdAt),
                    r.purchaseOrder ? (
                      <EntityLink key="o" href={linkTo.purchaseOrder(r.purchaseOrder.id)} mono>{r.purchaseOrder.number}</EntityLink>
                    ) : (
                      <span key="o" className="text-xs text-muted-foreground">—</span>
                    ),
                    // Whether the money came back or only the bill shrank is
                    // the whole explanation for how a return moved the balance.
                    <span key="m" className="text-xs">{t(`purchaseReturns.${r.refundMethod}`)}</span>,
                    <StatusChip key="s" status={r.status} />,
                    <span key="a" className="tabular-nums">{fmtMoney(r.totalAmount)}</span>,
                  ]}
                />
              </TabsContent>

              <TabsContent value="invoices">
                <MiniTable
                  cols={[t('quotations.number'), t('common.date'), t('common.status'), t('orders.paid'), t('common.total')]}
                  rows={invoices}
                  available={totals.invoices}
                  empty={t('common.noRecords')}
                  render={(i) => [
                    <EntityLink key="n" href={linkTo.invoice(i.id)} mono>{i.number}</EntityLink>,
                    fmtDate(i.issueDate),
                    <StatusChip key="s" status={i.status} />,
                    <span key="p" className="tabular-nums text-green-600 dark:text-green-400">{fmtMoney(i.paidAmount)}</span>,
                    <span key="t" className="tabular-nums">{fmtMoney(i.total)}</span>,
                  ]}
                />
              </TabsContent>

              <TabsContent value="prices">
                <MiniTable
                  cols={[t('common.name'), t('products.sku'), t('ui.costPrice')]}
                  rows={priceList}
                  empty={t('common.noRecords')}
                  render={(sp) => [
                    <EntityLink key="n" href={linkTo.product(sp.productId)}>{sp.product?.name}</EntityLink>,
                    <span key="k" className="font-mono text-xs">{sp.product?.sku}</span>,
                    <span key="p" className="tabular-nums">{fmtMoney(sp.supplierPrice, sp.currency)}</span>,
                  ]}
                />
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'good' | 'warn' | 'info' | 'muted' }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div
          className={cn(
            'text-2xl font-bold tabular-nums',
            tone === 'good' && 'text-green-600 dark:text-green-400',
            tone === 'warn' && 'text-amber-600 dark:text-amber-400',
            tone === 'info' && 'text-sky-600 dark:text-sky-400',
            tone === 'muted' && 'text-muted-foreground',
          )}
        >
          {value}
        </div>
      </CardContent>
    </Card>
  );
}

/** Icon and colour per event kind, so the list can be skimmed rather than read. */
const ACTIVITY_STYLE: Record<string, { icon: any; className: string }> = {
  PURCHASE_ORDER: { icon: ShoppingBag, className: 'bg-primary/10 text-primary' },
  GOODS_RECEIPT: { icon: PackageCheck, className: 'bg-sky-500/15 text-sky-600 dark:text-sky-400' },
  INVOICE: { icon: FileText, className: 'bg-muted text-muted-foreground' },
  PAYMENT: { icon: ArrowUpRight, className: 'bg-amber-500/15 text-amber-600 dark:text-amber-400' },
  REFUND_RECEIVED: { icon: ArrowDownLeft, className: 'bg-green-500/15 text-green-600 dark:text-green-400' },
  RETURN: { icon: Undo2, className: 'bg-muted text-muted-foreground' },
};

/**
 * Every event with this supplier, newest first.
 *
 * The tabs answer "show me the returns"; this answers "what happened", which
 * is the question someone arrives with when a balance looks wrong — an order
 * raised, goods received, half sent back, a credit note, a payment — and
 * which no single tab can answer because the events live in four tables.
 */
function ActivityLog({ entries, available }: { entries: any[]; available?: number }) {
  const t = useTranslations();
  const locale = useLocale();
  // Twelve events a page: with day headings between them that is still short
  // enough that the card does not grow a scrollbar of its own.
  const { page, setPage, slice, pageSize, total } = usePaged(entries, 12);

  /*
   * Grouped by local calendar day. The date is said once in a heading and each
   * event keeps only its time, so a day with three events reads as one story
   * rather than three timestamps to compare.
   */
  const days = useMemo(() => {
    const groups: { key: string; label: string; items: any[] }[] = [];
    for (const e of slice) {
      const d = new Date(e.date);
      const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      let g = groups[groups.length - 1];
      if (!g || g.key !== key) {
        g = {
          key,
          label: d.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
          items: [],
        };
        groups.push(g);
      }
      g.items.push(e);
    }
    return groups;
  }, [slice, locale]);

  if (entries.length === 0) {
    return <p className="py-8 text-center text-sm text-muted-foreground">{t('common.noRecords')}</p>;
  }
  return (
    <>
      <div className="space-y-6 py-3">
        {days.map((day) => (
          <section key={day.key}>
            <h3 className="mb-3 flex items-center gap-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <span>{day.label}</span>
              <span className="h-px flex-1 bg-border" />
            </h3>
            <ol>
              {day.items.map((e, i) => {
                const style = ACTIVITY_STYLE[e.type] ?? ACTIVITY_STYLE.INVOICE;
                const Icon = style.icon;
                const last = i === day.items.length - 1;
                return (
                  <li key={e.id} className="relative flex gap-3.5 pb-5 last:pb-0">
                    {/* The thread joining one event to the next within a day. */}
                    {!last && <span className="absolute start-[17px] top-10 bottom-1 w-px bg-border" aria-hidden />}
                    <span
                      className={cn(
                        'z-[1] flex h-9 w-9 shrink-0 items-center justify-center rounded-full ring-4 ring-card',
                        style.className,
                      )}
                    >
                      <Icon className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 flex-1 pt-0.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-sm font-semibold">{t(`suppliers.event.${e.type}`)}</span>
                        {e.number &&
                          (e.purchaseOrderId && (e.type === 'PURCHASE_ORDER' || e.type === 'GOODS_RECEIPT') ? (
                            <EntityLink href={linkTo.purchaseOrder(e.purchaseOrderId)} mono>{e.number}</EntityLink>
                          ) : (
                            <span className="font-mono text-xs text-muted-foreground">{e.number}</span>
                          ))}
                        {/* Only a real document status goes through the chip — it
                            translates from the shared status vocabulary, and a
                            payment method fed to it renders as a missing key. */}
                        {e.status && <StatusChip status={e.status} />}
                        {e.method && (
                          <span className="rounded-md border bg-muted/50 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            {e.type === 'RETURN' ? t(`purchaseReturns.${e.method}`) : t(`payments.${e.method}`)}
                          </span>
                        )}
                      </div>
                      {e.detail && <p className="mt-0.5 truncate text-xs text-muted-foreground">{e.detail}</p>}
                    </div>
                    <div className="shrink-0 pt-0.5 text-end">
                      {e.amount > 0 ? (
                        <div
                          className={cn(
                            'text-sm font-semibold tabular-nums',
                            e.direction === 'OUT' && 'text-amber-600 dark:text-amber-400',
                            e.direction === 'IN' && 'text-green-600 dark:text-green-400',
                          )}
                        >
                          {e.direction === 'OUT' ? '−' : e.direction === 'IN' ? '+' : ''}
                          {fmtMoney(e.amount)}
                        </div>
                      ) : null}
                      <div className="text-xs tabular-nums text-muted-foreground">
                        {new Date(e.date).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>
        ))}
      </div>
      <Pager page={page} pageSize={pageSize} total={total} available={available} onPageChange={setPage} />
    </>
  );
}

/** Compact, paged table for the document lists on this page. */
function MiniTable({
  cols, rows, render, empty, available,
}: {
  cols: string[]; rows: any[]; render: (row: any) => React.ReactNode[]; empty: string;
  /** True count behind `rows`, when the server sent only a window of them. */
  available?: number;
}) {
  const { page, setPage, slice, pageSize, total } = usePaged(rows, 10);
  if (rows.length === 0) return <p className="py-8 text-center text-sm text-muted-foreground">{empty}</p>;
  return (
    <div>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>{cols.map((c, i) => <TableHead key={i} className={i === cols.length - 1 ? 'text-end' : ''}>{c}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {slice.map((r, i) => (
              <TableRow key={r.id ?? i}>
                {render(r).map((cell, j) => (
                  <TableCell key={j} className={j === cols.length - 1 ? 'text-end' : ''}>{cell}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <Pager page={page} pageSize={pageSize} total={total} available={available} onPageChange={setPage} />
    </div>
  );
}
