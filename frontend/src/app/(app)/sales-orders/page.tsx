'use client';
import { ShoppingCart as PageIcon } from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Plus, CheckCircle2, Truck, XCircle, Undo2, Pencil, FileDown, MessageCircle, Banknote, CreditCard, Archive, RotateCcw, ScanLine, AlertTriangle, Receipt, Lock } from 'lucide-react';
import { api, errMsg, fmtMoney, fmtDate, downloadFile } from '../../../lib/api';
import { payOnce } from '../../../lib/pay-once';
import { cn } from '../../../lib/utils';
import { openWhatsApp, waMoney } from '../../../lib/whatsapp';
import DataTable from '../../../components/data-table';
import DateRangeFilter, { EMPTY_RANGE, DateRangeValue, rangeParams } from '../../../components/date-range-filter';
import ConfirmDialog from '../../../components/confirm-dialog';
import StatusChip from '../../../components/status-chip';
import Field from '../../../components/form-field';
import EntityLink, { linkTo } from '../../../components/entity-link';
import SerialSelector from '../../../components/serial-selector';
import SerialScanBar from '../../../components/serial-scan-bar';
import { clearPendingSerials, pendingSerialsFor } from '../../../lib/scan-handoff';
import { serialLines } from '../../../lib/serial-lines';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { FormattedNumberInput } from '../../../components/ui/formatted-number-input';
import { Select } from '../../../components/ui/select';
import { Textarea } from '../../../components/ui/textarea';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { todayIso } from '../../../lib/business-day';

export default function SalesOrdersPage() {
  const t = useTranslations();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [refreshKey, setRefreshKey] = useState(0);
  const [statusFilter, setStatusFilter] = useState('');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState('');
  const [openInvoiceFilter, setOpenInvoiceFilter] = useState('');
  const [range, setRange] = useState<DateRangeValue>(EMPTY_RANGE);
  const [confirmFor, setConfirmFor] = useState<any>(null);
  const [serialInputs, setSerialInputs] = useState<Record<string, string[]>>({});
  const [deliverFor, setDeliverFor] = useState<any>(null);
  const [deliverQty, setDeliverQty] = useState<Record<string, number>>({});
  const [cancelTarget, setCancelTarget] = useState<any>(null);
  const [deleteTarget, setDeleteTarget] = useState<any>(null);
  const [archived, setArchived] = useState(false);
  const [payFor, setPayFor] = useState<any>(null);
  const [payForm, setPayForm] = useState<any>({});

  const restore = async (row: any) => {
    try {
      await api.post(`/sales-orders/${row.id}/restore`);
      toast.success(t('common.saved'));
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const openPay = (row: any) => {
    setPayFor(row);
    setPayForm({ amount: row.outstanding, method: 'CASH', reference: '', paymentDate: todayIso() });
  };

  const doPay = async () => {
    try {
      await payOnce(`order:${payFor.id}`, (requestId) =>
        api.post(`/sales-orders/${payFor.id}/pay`, {
          requestId,
          amount: Number(payForm.amount),
          method: payForm.method,
          reference: payForm.reference || undefined,
          paymentDate: payForm.paymentDate || undefined,
        }),
      );
      toast.success(t('common.saved'));
      setPayFor(null);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  /**
   * An order whose refunds have given back everything it charged for.
   *
   * There is nothing left to do with such an order: the goods are back on the
   * shelf and the money has gone home, so delivering, paying, refunding again,
   * sending the invoice — even reading its payments back — would all act on a
   * sale that no longer exists. The row drops that whole cluster and keeps only
   * the two actions that are about the row rather than the sale: cancel, while
   * it is still open, and then delete or restore. Without those last two a
   * settled order could never be cleared out of the list.
   *
   * Deliberately independent of the status. Completing the last refund cancels
   * the order, so this is normally true alongside CANCELLED — but an order
   * whose auto-cancel did not land is just as finished, and still needs its
   * actions gone and its cancel button offered.
   */
  const settledByRefund = (r: any) => !!r.fullyRefunded;

  /**
   * A tab still being added to.
   *
   * The server decides this — the flag stays set after confirmation as a
   * record of how the order was raised, so reading it here would mark a
   * delivered order as still open. `openInvoice` is the derived answer.
   */
  const isOpen = (r: any) => !!r.openInvoice;

  /*
   * An open tab's total moves while someone else is adding to it, so a list
   * left on screen goes stale in a way an ordinary order list does not. It
   * refreshes itself only while there is something live to watch, and stops
   * the moment there is not — a poll running all day over a settled list is
   * load nobody asked for.
   */
  const [hasOpenTabs, setHasOpenTabs] = useState(false);
  useEffect(() => {
    if (!hasOpenTabs || archived) return;
    const timer = setInterval(() => setRefreshKey((k) => k + 1), 30_000);
    return () => clearInterval(timer);
  }, [hasOpenTabs, archived]);

  /** Close the tab without confirming it — it becomes an ordinary pending order. */
  const closeTab = async (row: any) => {
    try {
      await api.patch(`/sales-orders/${row.id}/open-invoice`, { isOpenInvoice: false });
      toast.success(t('common.saved'));
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  // Legacy entry point: /sales-orders?clientId=… now redirects to the client's
  // own new-order page, which is where that flow lives.
  useEffect(() => {
    const clientId = searchParams.get('clientId');
    if (clientId) router.replace(`/clients/${clientId}/new-order`);
  }, [searchParams, router]);

  const openConfirm = async (row: any) => {
    try {
      const { data } = await api.get(`/sales-orders/${row.id}`);
      setConfirmFor(data);
      // Serials scanned while the order was built come back pre-selected.
      setSerialInputs(pendingSerialsFor(row.id, serialLines(data.items ?? [])));
    } catch (err) {
      toast.error(errMsg(err));
    }
  };

/**
   * Items still short of the serials the order needs.
   *
   * The server refuses a confirm that leaves any of these outstanding, because
   * confirming moves stock whether or not the units were recorded. Checking the
   * same rule here means the operator is told before they press the button
   * rather than after.
   */
  const missingSerials = serialLines(confirmFor?.items ?? []).filter(
    (l) => (serialInputs[l.productId]?.filter(Boolean).length ?? 0) !== l.quantity,
  );

  const doConfirm = async () => {
    try {
      const serialAssignments = Object.entries(serialInputs)
        .filter(([, v]) => v.length > 0)
        .map(([productId, serialNumbers]) => ({ productId, serialNumbers }));
      await api.post(`/sales-orders/${confirmFor.id}/confirm`, { serialAssignments: serialAssignments.length ? serialAssignments : undefined });
      toast.success(t('common.saved'));
      clearPendingSerials(confirmFor.id);
      setConfirmFor(null);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const openDeliver = async (row: any) => {
    try {
      const { data } = await api.get(`/sales-orders/${row.id}`);
      setDeliverFor(data);
      setDeliverQty(Object.fromEntries(data.items.map((i: any) => [i.id, i.quantity - i.deliveredQty])));
    } catch (err) {
      toast.error(errMsg(err));
    }
  };

  const doDeliver = async () => {
    try {
      const deliveries = Object.entries(deliverQty)
        .filter(([, q]) => Number(q) > 0)
        .map(([itemId, q]) => ({ itemId, quantity: Number(q) }));
      await api.post(`/sales-orders/${deliverFor.id}/deliver`, { deliveries });
      toast.success(t('common.saved'));
      setDeliverFor(null);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader icon={PageIcon} title={t('orders.salesTitle')} subtitle={t('subtitles.salesOrders')} />
      <DataTable
        endpoint="/sales-orders"
        refreshKey={refreshKey}
        archived={archived}
        onArchivedChange={setArchived}
        extraParams={{
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(paymentStatusFilter ? { paymentStatus: paymentStatusFilter } : {}),
          ...(openInvoiceFilter ? { openInvoice: openInvoiceFilter } : {}),
          ...rangeParams(range),
        }}
        onRowClick={(r) => router.push(`/sales-orders/${r.id}`)}
        onData={(rows) => setHasOpenTabs(rows.some(isOpen))}
        filters={
          <>
            <Select className="w-44" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">{t('common.all')}</option>
              {['PENDING', 'CONFIRMED', 'PARTIALLY_DELIVERED', 'DELIVERED', 'CANCELLED'].map((s) => (
                <option key={s} value={s}>{t(`status.${s}`)}</option>
              ))}
            </Select>
            <Select className="w-36" value={paymentStatusFilter} onChange={(e) => setPaymentStatusFilter(e.target.value)}>
              <option value="">{t('orders.paymentStatus')}</option>
              <option value="UNPAID">{t('status.UNPAID')}</option>
              <option value="PARTIALLY_PAID">{t('status.PARTIALLY_PAID')}</option>
            </Select>
            <Select className="w-40" value={openInvoiceFilter} onChange={(e) => setOpenInvoiceFilter(e.target.value)}>
              <option value="">{t('orders.allOrders')}</option>
              <option value="true">{t('orders.openInvoicesOnly')}</option>
              <option value="false">{t('orders.closedOrdersOnly')}</option>
            </Select>
            <DateRangeFilter value={range} onChange={setRange} />
          </>
        }
        toolbar={
          <>
            <Button variant="outline" onClick={() => router.push('/sales-orders/scan')}>
              <ScanLine /> {t('scanOrder.action')}
            </Button>
            <Button onClick={() => router.push('/sales-orders/new')}>
              <Plus /> {t('orders.newSalesOrder')}
            </Button>
          </>
        }
        columns={[
          {
            key: 'number', label: t('quotations.number'), mobile: 'primary', className: 'w-28',
            render: (r) => (
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-sm font-semibold">{r.number}</span>
                {/* A tab is not a document yet, and the difference decides
                    whether the number on it can be quoted to a customer. */}
                {isOpen(r) && <Receipt className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />}
              </div>
            ),
          },
          {
            key: 'client', label: t('common.client'),
            render: (r) => <EntityLink href={linkTo.client(r.clientId)}>{r.client?.name}</EntityLink>,
          },
          { key: 'orderDate', label: t('common.date'), className: 'w-24 whitespace-nowrap', render: (r) => fmtDate(r.orderDate) },
          {
            // What the order is worth now, not what it originally charged: a
            // refund gives part of the sale back, and paid and remaining beside
            // it are already measured against the smaller figure. The original
            // stays on the row, struck through, so a total that dropped has a
            // visible reason rather than looking like an edit.
            key: 'total', label: t('common.total'), className: 'w-28 text-end',
            render: (r) => (
              <div className="flex flex-col items-end leading-tight">
                <span className="tabular-nums font-medium">{fmtMoney(r.netTotal ?? r.total)}</span>
                {Number(r.refundedTotal) > 0 && (
                  <span className="text-xs tabular-nums text-muted-foreground line-through">{fmtMoney(r.total)}</span>
                )}
                {/* On a tab the total is a running figure, not a bill. Saying
                    how many lines it stands on is what makes that readable. */}
                {isOpen(r) && (
                  <span className="text-xs tabular-nums text-amber-600 dark:text-amber-400">
                    {t('orders.runningTotal', { count: r.itemCount ?? 0 })}
                  </span>
                )}
              </div>
            ),
          },
          {
            key: 'paidAmount', label: t('orders.paid'), className: 'w-28 text-end',
            render: (r) => <span className="tabular-nums text-green-600 dark:text-green-400">{fmtMoney(r.paidAmount ?? 0)}</span>,
          },
          {
            key: 'outstanding', label: t('orders.remaining'), className: 'w-28 text-end',
            render: (r) => (
              <span className={`tabular-nums ${Number(r.outstanding) > 0 && r.status !== 'CANCELLED' ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
                {fmtMoney(r.outstanding ?? 0)}
              </span>
            ),
          },
          {
            // A cancelled order reads CANCELLED, which is both the truth and
            // what the archive's own actions key off. REFUNDED is only for the
            // window before the cancel lands, where the status it is frozen on
            // (usually DELIVERED) would otherwise describe a sale given back.
            key: 'status', label: t('common.status'), className: 'w-32',
            render: (r) =>
              // OPEN beats PENDING: both are the same stored status, and which
              // of the two it is decides whether the row wants confirming or
              // leaving alone.
              isOpen(r) ? (
                <StatusChip status="OPEN" />
              ) : (
                <StatusChip status={settledByRefund(r) && r.status !== 'CANCELLED' ? 'REFUNDED' : r.status} />
              ),
          },
          {
            key: 'actions', label: '',
            render: (r) => (
              <div className="flex justify-end gap-1">
                {!settledByRefund(r) && (
                  <>
                    {r.status === 'PENDING' && (
                      <Button variant="ghost" size="icon" className="h-8 w-8" title={t('common.edit')} onClick={(e) => { e.stopPropagation(); router.push(`/sales-orders/${r.id}/edit`); }}>
                        <Pencil />
                      </Button>
                    )}
                    {/* Closing a tab is confirming it, so the two share a
                        button — only the wording changes, because "confirm"
                        and "close this tab and bill it" are the same act. */}
                    {r.status === 'PENDING' && (
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-primary" title={isOpen(r) ? t('orders.closeAndBill') : t('orders.confirmOrder')} onClick={(e) => { e.stopPropagation(); openConfirm(r); }}>
                        <CheckCircle2 />
                      </Button>
                    )}
                    {/* Take it off the tab list without billing it: the
                        customer left it for later, and it becomes an ordinary
                        pending order rather than something still being added to. */}
                    {isOpen(r) && (
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground" title={t('orders.stopOpenInvoice')} onClick={(e) => { e.stopPropagation(); closeTab(r); }}>
                        <Lock />
                      </Button>
                    )}
                    {['CONFIRMED', 'PARTIALLY_DELIVERED'].includes(r.status) && (
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-primary" title={t('orders.deliver')} onClick={(e) => { e.stopPropagation(); openDeliver(r); }}>
                        <Truck />
                      </Button>
                    )}
                    {r.status !== 'CANCELLED' && Number(r.outstanding) > 0 && (
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-green-600 dark:text-green-400" title={t('orders.pay')} onClick={(e) => { e.stopPropagation(); openPay(r); }}>
                        <Banknote />
                      </Button>
                    )}
                    <Button
                      variant="ghost" size="icon" className="h-8 w-8" title={t('orders.viewPayments')}
                      onClick={(e) => { e.stopPropagation(); router.push(`/payments?salesOrderId=${r.id}&orderNumber=${encodeURIComponent(r.number)}`); }}
                    >
                      <CreditCard />
                    </Button>
                    {['CONFIRMED', 'PARTIALLY_DELIVERED', 'DELIVERED'].includes(r.status) && (
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-amber-600" title={t('refunds.newRefund')} onClick={(e) => { e.stopPropagation(); router.push(`/sales-orders/${r.id}/refund`); }}>
                        <Undo2 />
                      </Button>
                    )}
                    {r.status !== 'CANCELLED' && (
                      <Button
                        variant="ghost" size="icon" className="h-8 w-8 text-blue-600 dark:text-blue-400" title={t('orders.invoicePdf')}
                        onClick={async (e) => {
                          e.stopPropagation();
                          try {
                            await downloadFile(`/sales-orders/${r.id}/invoice-pdf`, `invoice-${r.number}.pdf`);
                            setRefreshKey((k) => k + 1);
                          } catch (err) {
                            toast.error(errMsg(err));
                          }
                        }}
                      >
                        <FileDown />
                      </Button>
                    )}
                    {r.status !== 'CANCELLED' && (
                      <Button
                        variant="ghost" size="icon" className="h-8 w-8 text-green-600 dark:text-green-400" title={t('orders.shareInvoice')}
                        onClick={(e) => {
                          e.stopPropagation();
                          const balance = Number(r.outstanding ?? 0);
                          const text = t('orders.waInvoiceMessage', {
                            number: r.number,
                            // The refunded total, so the customer is quoted the
                            // bill the balance beneath it was worked out from.
                            total: waMoney(r.netTotal ?? r.total),
                            balance: waMoney(balance),
                            // Under a cent is settled — the note says so rather than
                            // leaving the customer to read "$0.00" and wonder.
                            paidInFull: balance < 0.01 ? 'yes' : 'no',
                          });
                          // The chat opens with the greeting typed; the invoice PDF
                          // is attached there by hand — wa.me cannot carry a file.
                          if (!openWhatsApp(r.client?.phone, text)) toast.warning(t('common.waNoNumber'));
                        }}
                      >
                        <MessageCircle />
                      </Button>
                    )}
                  </>
                )}
                {r.cancellable && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive" title={t('orders.cancelOrder')} onClick={(e) => { e.stopPropagation(); setCancelTarget(r); }}>
                    <XCircle />
                  </Button>
                )}
                {/*
                  Only a cancelled order can be removed, and every archived one
                  is cancelled — so the actions above, all of which are gated on
                  a live status, need no `archived` guard of their own. "View
                  payments" is the exception that does render on a cancelled
                  row: its payment history is still worth reading back on an
                  order that was cancelled rather than refunded away.
                */}
                {!archived && r.status === 'CANCELLED' && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-red-600 dark:text-red-400" title={t('common.archive')} onClick={(e) => { e.stopPropagation(); setDeleteTarget(r); }}>
                    <Archive />
                  </Button>
                )}
                {archived && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-emerald-600 dark:text-emerald-400" title={t('common.restore')} onClick={(e) => { e.stopPropagation(); restore(r); }}>
                    <RotateCcw />
                  </Button>
                )}
              </div>
            ),
          },
        ]}
      />


      {/* Confirm w/ serials */}
      <Dialog open={!!confirmFor} onOpenChange={(v) => !v && setConfirmFor(null)}>
        <DialogContent wide>
          <DialogHeader>
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                <CheckCircle2 className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <DialogTitle>{t('orders.confirmOrder')}</DialogTitle>
                <p className="truncate text-sm text-muted-foreground">
                  {confirmFor?.number}
                  {confirmFor?.client?.name ? ` · ${confirmFor.client.name}` : ''}
                </p>
              </div>
            </div>
          </DialogHeader>

          <div className="space-y-3">
            <SerialScanBar
              items={serialLines(confirmFor?.items ?? [])}
              value={serialInputs}
              onChange={setSerialInputs}
            />
            <div className="divide-y overflow-hidden rounded-lg border">
              {(confirmFor?.items ?? []).map((i: any) => {
                const lines = serialLines(confirmFor?.items ?? []).filter((l) => l.rowId === i.id);
                const needed = lines.reduce((n, l) => n + l.quantity, 0);
                const picked = lines.reduce((n, l) => n + (serialInputs[l.productId]?.filter(Boolean).length ?? 0), 0);
                const complete = picked >= needed;
                return (
                  <div key={i.id} className="p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium">{i.product?.name ?? i.description}</div>
                        <div className="text-xs text-muted-foreground tabular-nums">
                          {i.quantity} × {fmtMoney(i.unitPrice)}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {lines.length > 0 && (
                          <span
                            className={cn(
                              'rounded-md px-2 py-1 text-xs font-semibold tabular-nums',
                              complete ? 'bg-green-500/15 text-green-600 dark:text-green-400' : 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
                            )}
                          >
                            {picked}/{needed}
                          </span>
                        )}
                        <span className="text-sm font-semibold tabular-nums">{fmtMoney(i.lineTotal)}</span>
                      </div>
                    </div>
                    {lines.map((l) => (
                      <div key={l.productId} className="mt-3">
                        {l.inBundle && <div className="mb-1.5 text-xs font-medium">{l.name}</div>}
                        <SerialSelector
                          productId={l.productId}
                          required={l.quantity}
                          value={serialInputs[l.productId] ?? []}
                          onChange={(serials) => setSerialInputs({ ...serialInputs, [l.productId]: serials })}
                        />
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-between rounded-lg bg-muted/50 px-3.5 py-2.5 text-sm font-semibold">
              <span>{t('common.total')}</span>
              <span className="tabular-nums">{fmtMoney(confirmFor?.total)}</span>
            </div>

            {missingSerials.length > 0 && (
              <div className="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-700 dark:text-amber-400">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {t('orders.serialsIncomplete', { count: missingSerials.length })}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmFor(null)}>{t('common.cancel')}</Button>
            <Button onClick={doConfirm} disabled={missingSerials.length > 0}>
              <CheckCircle2 /> {t('common.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Deliver */}
      <Dialog open={!!deliverFor} onOpenChange={(v) => !v && setDeliverFor(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('orders.deliver')} — {deliverFor?.number}</DialogTitle></DialogHeader>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('common.product')}</TableHead>
                <TableHead className="text-end">{t('orders.delivered')}</TableHead>
                <TableHead className="w-28">{t('common.quantity')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(deliverFor?.items ?? []).map((i: any) => (
                <TableRow key={i.id}>
                  <TableCell>{i.product?.name ?? i.description}</TableCell>
                  <TableCell className="text-end tabular-nums">{i.deliveredQty}/{i.quantity}</TableCell>
                  <TableCell>
                    <Input type="number" min={0} max={i.quantity - i.deliveredQty} value={deliverQty[i.id] ?? 0} onChange={(e) => setDeliverQty({ ...deliverQty, [i.id]: Number(e.target.value) })} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeliverFor(null)}>{t('common.cancel')}</Button>
            <Button onClick={doDeliver}>{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Pay */}
      <Dialog open={!!payFor} onOpenChange={(v) => !v && setPayFor(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('orders.pay')} — {payFor?.number}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="flex justify-between rounded-md bg-muted p-3 text-sm">
              <span>{t('common.total')}: <b className="tabular-nums">{fmtMoney(payFor?.netTotal ?? payFor?.total ?? 0)}</b></span>
              <span>{t('orders.paid')}: <b className="tabular-nums">{fmtMoney(payFor?.paidAmount ?? 0)}</b></span>
              <span>{t('orders.remaining')}: <b className="tabular-nums">{fmtMoney(payFor?.outstanding ?? 0)}</b></span>
            </div>
            <Field label={t('common.amount')}>
              <FormattedNumberInput placeholder="0.00" value={payForm.amount ?? ''} onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} />
            </Field>
            <Field label={t('common.method')}>
              <Select value={payForm.method} onChange={(e) => setPayForm({ ...payForm, method: e.target.value })}>
                {['CASH', 'WHISH', 'OMT'].map((m) => (
                  <option key={m} value={m}>{t(`payments.${m}`)}</option>
                ))}
              </Select>
            </Field>
            <Field label={t('payments.paymentDate')}>
              <Input type="date" value={payForm.paymentDate ?? ''} onChange={(e) => setPayForm({ ...payForm, paymentDate: e.target.value })} />
            </Field>
            <Field label={t('common.reference')}>
              <Input value={payForm.reference ?? ''} onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })} />
            </Field>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPayFor(null)}>{t('common.cancel')}</Button>
            <Button onClick={doPay} disabled={!Number(payForm.amount)}>{t('orders.pay')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!cancelTarget}
        onOpenChange={(v) => !v && setCancelTarget(null)}
        description={t('orders.confirmCancels')}
        requireText={t('common.deleteWord')}
        onConfirm={async () => {
          try {
            await api.post(`/sales-orders/${cancelTarget.id}/cancel`);
            toast.success(t('common.saved'));
            setRefreshKey((k) => k + 1);
          } catch (e) {
            toast.error(errMsg(e));
          }
        }}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(v) => !v && setDeleteTarget(null)}
        description={t('orders.confirmDeleteOrder')}
        requireText={t('common.deleteWord')}
        usagePath={deleteTarget ? `/sales-orders/${deleteTarget.id}/usage` : undefined}
        onConfirm={async () => {
          try {
            const { data } = await api.delete(`/sales-orders/${deleteTarget.id}`);
            // An order cancelled before anything came of it is deleted outright;
            // one that left invoices or stock movements behind is archived.
            toast.success(data?.mode === 'PURGED' ? t('common.purgedToast') : t('common.archivedToast'));
            setRefreshKey((k) => k + 1);
          } catch (e) {
            toast.error(errMsg(e));
          }
        }}
      />
    </div>
  );
}
