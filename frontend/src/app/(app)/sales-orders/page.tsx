'use client';
import { ShoppingCart as PageIcon } from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Plus, CheckCircle2, Truck, XCircle, Undo2, Pencil, FileDown, MessageCircle, Banknote, CreditCard, Trash2, RotateCcw, ScanLine, AlertTriangle } from 'lucide-react';
import { api, errMsg, fmtMoney, fmtDate, downloadFile } from '../../../lib/api';
import { cn } from '../../../lib/utils';
import { openWhatsApp, waMoney } from '../../../lib/whatsapp';
import DataTable from '../../../components/data-table';
import ConfirmDialog from '../../../components/confirm-dialog';
import StatusChip from '../../../components/status-chip';
import Field from '../../../components/form-field';
import EntityLink, { linkTo } from '../../../components/entity-link';
import SerialSelector from '../../../components/serial-selector';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { FormattedNumberInput } from '../../../components/ui/formatted-number-input';
import { Select } from '../../../components/ui/select';
import { Textarea } from '../../../components/ui/textarea';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';

export default function SalesOrdersPage() {
  const t = useTranslations();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [refreshKey, setRefreshKey] = useState(0);
  const [statusFilter, setStatusFilter] = useState('');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState('');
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
    setPayForm({ amount: row.outstanding, method: 'CASH', reference: '', paymentDate: new Date().toISOString().slice(0, 10) });
  };

  const doPay = async () => {
    try {
      await api.post(`/sales-orders/${payFor.id}/pay`, {
        amount: Number(payForm.amount),
        method: payForm.method,
        reference: payForm.reference || undefined,
        paymentDate: payForm.paymentDate || undefined,
      });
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
   * There is nothing left to do with such an order but close it out: the goods
   * are back on the shelf and the money has gone home, so delivering, paying,
   * refunding again or sending the invoice would all act on a sale that no
   * longer exists. The row hides those actions and reads REFUNDED instead of
   * the status the order is frozen on (usually DELIVERED, which now misleads).
   *
   * Once it is cancelled the order goes back to reading CANCELLED, so the
   * archive's own delete and restore actions are unaffected.
   */
  const settledByRefund = (r: any) => r.fullyRefunded && r.status !== 'CANCELLED';

  // Legacy entry point: /sales-orders?clientId=… now redirects to the client's
  // own new-order page, which is where that flow lives.
  useEffect(() => {
    const clientId = searchParams.get('clientId');
    if (clientId) router.replace(`/clients/${clientId}/new-order`);
  }, [searchParams, router]);

  const openConfirm = async (row: any) => {
    const { data } = await api.get(`/sales-orders/${row.id}`);
    setConfirmFor(data);
    setSerialInputs({});
  };

/**
   * Items still short of the serials the order needs.
   *
   * The server refuses a confirm that leaves any of these outstanding, because
   * confirming moves stock whether or not the units were recorded. Checking the
   * same rule here means the operator is told before they press the button
   * rather than after.
   */
  const missingSerials = ((confirmFor?.items ?? []) as any[]).filter(
    (i) =>
      i.productId &&
      !i.isComposite &&
      !i.product?.isService &&
      i.product?.trackSerials &&
      i.product?.requireSerialOnSale !== false &&
      (serialInputs[i.productId]?.filter(Boolean).length ?? 0) !== Number(i.quantity),
  );

  const doConfirm = async () => {
    try {
      const serialAssignments = Object.entries(serialInputs)
        .filter(([, v]) => v.length > 0)
        .map(([productId, serialNumbers]) => ({ productId, serialNumbers }));
      await api.post(`/sales-orders/${confirmFor.id}/confirm`, { serialAssignments: serialAssignments.length ? serialAssignments : undefined });
      toast.success(t('common.saved'));
      setConfirmFor(null);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const openDeliver = async (row: any) => {
    const { data } = await api.get(`/sales-orders/${row.id}`);
    setDeliverFor(data);
    setDeliverQty(Object.fromEntries(data.items.map((i: any) => [i.id, i.quantity - i.deliveredQty])));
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
        extraParams={{ ...(statusFilter ? { status: statusFilter } : {}), ...(paymentStatusFilter ? { paymentStatus: paymentStatusFilter } : {}) }}
        onRowClick={(r) => router.push(`/sales-orders/${r.id}`)}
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
            </Select>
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
          { key: 'number', label: t('quotations.number'), mobile: 'primary', className: 'w-28', render: (r) => <span className="font-mono text-sm font-semibold">{r.number}</span> },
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
          { key: 'status', label: t('common.status'), className: 'w-32', render: (r) => <StatusChip status={settledByRefund(r) ? 'REFUNDED' : r.status} /> },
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
                    {r.status === 'PENDING' && (
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-primary" title={t('orders.confirmOrder')} onClick={(e) => { e.stopPropagation(); openConfirm(r); }}>
                        <CheckCircle2 />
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
                  Only a cancelled order can be removed, so nothing else in this
                  row needs an `archived` guard: every archived order is a
                  cancelled one, and none of the actions above render for those.
                */}
                {!archived && r.status === 'CANCELLED' && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-red-600 dark:text-red-400" title={t('common.delete')} onClick={(e) => { e.stopPropagation(); setDeleteTarget(r); }}>
                    <Trash2 />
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
            <div className="divide-y overflow-hidden rounded-lg border">
              {(confirmFor?.items ?? []).map((i: any) => {
                const needsSerials = i.product?.trackSerials && i.product?.requireSerialOnSale !== false;
                const picked = serialInputs[i.productId]?.filter(Boolean).length ?? 0;
                const complete = picked >= Number(i.quantity);
                return (
                  <div key={i.id} className="p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium">{i.product?.name}</div>
                        <div className="text-xs text-muted-foreground tabular-nums">
                          {i.quantity} × {fmtMoney(i.unitPrice)}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {needsSerials && (
                          <span
                            className={cn(
                              'rounded-md px-2 py-1 text-xs font-semibold tabular-nums',
                              complete ? 'bg-green-500/15 text-green-600 dark:text-green-400' : 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
                            )}
                          >
                            {picked}/{i.quantity}
                          </span>
                        )}
                        <span className="text-sm font-semibold tabular-nums">{fmtMoney(i.lineTotal)}</span>
                      </div>
                    </div>
                    {needsSerials && (
                      <div className="mt-3">
                        <SerialSelector
                          productId={i.productId}
                          required={i.quantity}
                          value={serialInputs[i.productId] ?? []}
                          onChange={(serials) => setSerialInputs({ ...serialInputs, [i.productId]: serials })}
                        />
                      </div>
                    )}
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
                  <TableCell>{i.product?.name}</TableCell>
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
