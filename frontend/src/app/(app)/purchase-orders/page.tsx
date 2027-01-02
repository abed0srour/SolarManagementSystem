'use client';
import { PackagePlus as PageIcon } from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Plus, PackageCheck, Banknote, CreditCard, Undo2, XCircle, Trash2, RotateCcw, Printer } from 'lucide-react';
import { api, errMsg, fmtMoney, fmtDate, printPdf } from '../../../lib/api';
import { payOnce } from '../../../lib/pay-once';
import DataTable from '../../../components/data-table';
import DateRangeFilter, { EMPTY_RANGE, DateRangeValue, rangeParams } from '../../../components/date-range-filter';
import ConfirmDialog from '../../../components/confirm-dialog';
import EntityLink, { linkTo } from '../../../components/entity-link';
import StatusChip from '../../../components/status-chip';
import Field from '../../../components/form-field';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { FormattedNumberInput } from '../../../components/ui/formatted-number-input';
import { Select } from '../../../components/ui/select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import { todayIso } from '../../../lib/business-day';

export default function PurchaseOrdersPage() {
  const t = useTranslations();
  const router = useRouter();
  const [refreshKey, setRefreshKey] = useState(0);
  const [range, setRange] = useState<DateRangeValue>(EMPTY_RANGE);
  const [statusFilter, setStatusFilter] = useState('');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState('');
  const [payFor, setPayFor] = useState<any>(null);
  const [payForm, setPayForm] = useState<any>({});
  const [cancelTarget, setCancelTarget] = useState<any>(null);
  const [deleteTarget, setDeleteTarget] = useState<any>(null);
  const [archived, setArchived] = useState(false);

  const restore = async (row: any) => {
    try {
      await api.post(`/purchase-orders/${row.id}/restore`);
      toast.success(t('common.saved'));
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  // Returned goods already came off the bill server-side, so trust its figure.
  const remainingOf = (row: any) =>
    Number(row.remainingAmount ?? Math.max(0, Number(row.total) - Number(row.paidAmount ?? 0)));

  const openPay = (row: any) => {
    setPayForm({ amount: remainingOf(row), method: 'CASH', reference: '', notes: '', paymentDate: todayIso() });
    setPayFor(row);
  };

  const doPay = async () => {
    try {
      await payOnce(`po:${payFor.id}`, (requestId) =>
        api.post(`/purchase-orders/${payFor.id}/pay`, {
          requestId,
          amount: Number(payForm.amount),
          method: payForm.method,
          reference: payForm.reference || undefined,
          notes: payForm.notes || undefined,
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

  return (
    <div className="space-y-4">
      <PageHeader icon={PageIcon} title={t('orders.purchaseTitle')} subtitle={t('subtitles.purchaseOrders')} />
      <DataTable
        endpoint="/purchase-orders"
        refreshKey={refreshKey}
        archived={archived}
        onArchivedChange={setArchived}
        extraParams={{
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(paymentStatusFilter ? { paymentStatus: paymentStatusFilter } : {}),
          ...rangeParams(range),
        }}
        onRowClick={(r) => router.push(`/purchase-orders/${r.id}/edit`)}
        filters={
          <>
            <Select className="w-44" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">{t('common.all')}</option>
              {['DRAFT', 'SENT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'CANCELLED'].map((s) => (
                <option key={s} value={s}>{t(`status.${s}`)}</option>
              ))}
            </Select>
            <Select className="w-36" value={paymentStatusFilter} onChange={(e) => setPaymentStatusFilter(e.target.value)}>
              <option value="">{t('orders.paymentStatus')}</option>
              <option value="UNPAID">{t('status.UNPAID')}</option>
              <option value="PARTIALLY_PAID">{t('status.PARTIALLY_PAID')}</option>
              <option value="PAID">{t('status.PAID')}</option>
            </Select>
            <DateRangeFilter value={range} onChange={setRange} />
          </>
        }
        toolbar={
          <Button onClick={() => router.push('/purchase-orders/new')}>
            <Plus /> {t('orders.newPurchaseOrder')}
          </Button>
        }
        columns={[
          { key: 'number', label: t('quotations.number'), mobile: 'primary', className: 'w-28', render: (r) => <span className="font-mono text-sm font-semibold">{r.number}</span> },
          {
            key: 'supplier', label: t('common.supplier'),
            render: (r) => <EntityLink href={linkTo.supplier(r.supplierId)}>{r.supplier?.name}</EntityLink>,
          },
          { key: 'createdAt', label: t('common.date'), className: 'w-24 whitespace-nowrap', render: (r) => fmtDate(r.createdAt) },
          { key: 'total', label: t('common.total'), className: 'w-28 text-end', render: (r) => <span className="tabular-nums font-medium">{fmtMoney(r.total, r.currency)}</span> },
          {
            key: 'remaining', label: t('orders.remaining'), className: 'w-28 text-end',
            render: (r) => {
              const remaining = remainingOf(r);
              return (
                <span className={`tabular-nums ${remaining > 0 ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
                  {fmtMoney(remaining, r.currency)}
                </span>
              );
            },
          },
          { key: 'paymentStatus', label: t('orders.paymentStatus'), className: 'w-28', render: (r) => <StatusChip status={r.paymentStatus ?? 'UNPAID'} /> },
          { key: 'status', label: t('common.status'), className: 'w-32', render: (r) => <StatusChip status={r.status} /> },
          {
            key: 'actions', label: '',
            render: (r) => (
              <div className="flex justify-end gap-1">
                {!archived && ['DRAFT', 'SENT', 'PARTIALLY_RECEIVED'].includes(r.status) && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-green-600 dark:text-green-400" title={t('orders.receive')} onClick={(e) => { e.stopPropagation(); router.push(`/purchase-orders/${r.id}/receive`); }}>
                    <PackageCheck />
                  </Button>
                )}
                {!archived && r.status !== 'CANCELLED' && r.paymentStatus !== 'PAID' && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-green-600" title={t('orders.pay')} onClick={(e) => { e.stopPropagation(); openPay(r); }}>
                    <Banknote />
                  </Button>
                )}
                <Button
                  variant="ghost" size="icon" className="h-8 w-8" title={t('orders.printPurchaseOrder')}
                  onClick={(e) => { e.stopPropagation(); printPdf(`/purchase-orders/${r.id}/pdf`).catch((err) => toast.error(errMsg(err))); }}
                >
                  <Printer />
                </Button>
                <Button
                  variant="ghost" size="icon" className="h-8 w-8" title={t('orders.viewPayments')}
                  onClick={(e) => { e.stopPropagation(); router.push(`/payments?purchaseOrderId=${r.id}&orderNumber=${encodeURIComponent(r.number)}`); }}
                >
                  <CreditCard />
                </Button>
                {/* Only meaningful once something has actually been received. */}
                {!archived && r.status !== 'CANCELLED' && (r.items ?? []).some((i: any) => i.receivedQty > i.returnedQty) && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-amber-600 dark:text-amber-400" title={t('purchaseReturns.returnToSupplier')} onClick={(e) => { e.stopPropagation(); router.push(`/purchase-orders/${r.id}/return`); }}>
                    <Undo2 />
                  </Button>
                )}
                {!archived && r.cancellable && (
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive" title={t('orders.cancelOrder')} onClick={(e) => { e.stopPropagation(); setCancelTarget(r); }}>
                    <XCircle />
                  </Button>
                )}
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

      {/* Pay */}
      <Dialog open={!!payFor} onOpenChange={(v) => !v && setPayFor(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('orders.pay')} — {payFor?.number}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="flex justify-between rounded-md bg-muted p-3 text-sm">
              <span>{t('common.total')}: <b className="tabular-nums">{fmtMoney(payFor?.total ?? 0, payFor?.currency)}</b></span>
              <span>{t('orders.paid')}: <b className="tabular-nums">{fmtMoney(payFor?.paidAmount ?? 0, payFor?.currency)}</b></span>
              <span>{t('orders.remaining')}: <b className="tabular-nums">{fmtMoney(payFor ? remainingOf(payFor) : 0, payFor?.currency)}</b></span>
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
            <Field label={t('common.notes')}>
              <Input value={payForm.notes ?? ''} onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })} />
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
        description={t('orders.confirmCancelPurchaseOrder')}
        requireText={t('common.deleteWord')}
        onConfirm={async () => {
          try {
            await api.post(`/purchase-orders/${cancelTarget.id}/cancel`);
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
        description={t('orders.confirmDeletePurchaseOrder')}
        requireText={t('common.deleteWord')}
        usagePath={deleteTarget ? `/purchase-orders/${deleteTarget.id}/usage` : undefined}
        onConfirm={async () => {
          try {
            const { data } = await api.delete(`/purchase-orders/${deleteTarget.id}`);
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
