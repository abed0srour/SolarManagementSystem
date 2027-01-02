'use client';
import { CreditCard as PageIcon } from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Plus, Trash2, X } from 'lucide-react';
import { api, errMsg, fmtMoney, fmtDate } from '../../../lib/api';
import { payOnce } from '../../../lib/pay-once';
import DataTable from '../../../components/data-table';
import DateRangeFilter, { EMPTY_RANGE, DateRangeValue, rangeParams } from '../../../components/date-range-filter';
import ConfirmDialog from '../../../components/confirm-dialog';
import EntityLink, { linkTo } from '../../../components/entity-link';
import Field from '../../../components/form-field';
import { ClientPicker, SupplierPicker, InvoicePicker, PurchaseOrderPicker } from '../../../components/entity-picker';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { FormattedNumberInput } from '../../../components/ui/formatted-number-input';
import { Select } from '../../../components/ui/select';
import { Badge } from '../../../components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import LoadError from '../../../components/load-error';
import { invoiceOwed } from '../../../components/pay-dialog';

export default function PaymentsPage() {
  const t = useTranslations();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [refreshKey, setRefreshKey] = useState(0);
  const [sideError, setSideError] = useState<unknown>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<any>({});
  const [directionFilter, setDirectionFilter] = useState('');
  const [range, setRange] = useState<DateRangeValue>(EMPTY_RANGE);
  const [dueSchedules, setDueSchedules] = useState<any[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<any>(null);

  // A "View payments" button on a sales/purchase order links here with the
  // order's id (and its number, so the banner below needs no extra fetch).
  const salesOrderId = searchParams.get('salesOrderId') ?? undefined;
  const purchaseOrderId = searchParams.get('purchaseOrderId') ?? undefined;
  const orderNumber = searchParams.get('orderNumber') ?? undefined;
  const orderFilter = salesOrderId ? { salesOrderId } : purchaseOrderId ? { purchaseOrderId } : undefined;

  useEffect(() => {
    setSideError(null);
    api.get('/payments/due-schedules')
      .then((r) => setDueSchedules(r.data))
      .catch((e) => {
        setDueSchedules([]);
        setSideError(e);
      });
  }, [refreshKey]);

  /** Set while asking whether what is over the invoice's balance becomes store credit. */
  const [overBy, setOverBy] = useState(0);
  const onAccount = !form.invoice && !!form.client && !form.supplier && !form.purchaseOrder;

  const save = async (creditExtra?: number) => {
    try {
      if (!creditExtra && form.direction !== 'OUTGOING' && form.invoice && form.method !== 'STORE_CREDIT') {
        const { data: inv } = await api.get(`/invoices/${form.invoice.id}`);
        const over = Math.round((Number(form.amount) - invoiceOwed(inv)) * 100) / 100;
        if (over > 0.001 && inv.clientId && invoiceOwed(inv) > 0) return setOverBy(over);
      }
      await payOnce(`new:${form.direction ?? 'INCOMING'}:${form.invoice?.id ?? form.purchaseOrder?.id ?? form.client?.id ?? form.supplier?.id ?? ''}`, (requestId) =>
        api.post('/payments', {
          requestId,
          direction: form.direction ?? 'INCOMING',
          invoiceId: form.invoice?.id,
          clientId: form.client?.id,
          supplierId: form.supplier?.id,
          // What settles the order. Without it the payment was recorded but paid
          // nothing off, and the supplier kept showing a balance already cleared.
          purchaseOrderId: form.purchaseOrder?.id,
          method: form.method ?? 'CASH',
          amount: Number(form.amount),
          creditExtra,
          paymentDate: form.paymentDate || undefined,
          reference: form.reference || undefined,
          notes: form.notes || undefined,
        }),
      );
      toast.success(t('common.saved'));
      setOpen(false);
      setOverBy(0);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setOverBy(0);
      toast.error(errMsg(e));
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader icon={PageIcon} title={t('payments.title')} subtitle={t('subtitles.payments')} />

      {!!sideError && <LoadError error={sideError} onRetry={() => setRefreshKey((k) => k + 1)} />}

      {dueSchedules.length > 0 && (
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">{t('payments.dueSchedules')}</CardTitle></CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('payments.invoice')}</TableHead>
                  <TableHead>{t('common.client')}</TableHead>
                  <TableHead>{t('invoices.installment')}</TableHead>
                  <TableHead>{t('common.dueDate')}</TableHead>
                  <TableHead className="text-end">{t('common.amount')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {dueSchedules.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell>
                      <EntityLink href={linkTo.invoice(s.invoiceId ?? s.invoice?.id)} mono>{s.invoice?.number}</EntityLink>
                    </TableCell>
                    <TableCell>
                      <EntityLink href={linkTo.client(s.invoice?.clientId ?? s.invoice?.client?.id)}>
                        {s.invoice?.client?.name}
                      </EntityLink>
                    </TableCell>
                    <TableCell>#{s.installmentNo}</TableCell>
                    <TableCell>
                      {fmtDate(s.dueDate)} {s.isOverdue && <Badge variant="destructive">{t('status.OVERDUE')}</Badge>}
                    </TableCell>
                    <TableCell className="text-end tabular-nums">{fmtMoney(s.amount)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {orderFilter && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-sm">
          <span>{t('payments.filteredByOrder', { number: orderNumber ?? '' })}</span>
          <Button variant="ghost" size="sm" onClick={() => router.push('/payments')}>
            <X /> {t('common.clear')}
          </Button>
        </div>
      )}

      <DataTable
        canBatchDelete={false}
        endpoint="/payments"
        refreshKey={refreshKey}
        extraParams={{ ...(directionFilter ? { direction: directionFilter } : {}), ...orderFilter, ...rangeParams(range) }}
        filters={
          <>
            <Select className="w-full sm:w-36" value={directionFilter} onChange={(e) => setDirectionFilter(e.target.value)}>
              <option value="">{t('common.all')}</option>
              <option value="INCOMING">{t('payments.INCOMING')}</option>
              <option value="OUTGOING">{t('payments.OUTGOING')}</option>
            </Select>
            <DateRangeFilter value={range} onChange={setRange} />
          </>
        }
        toolbar={
          <Button onClick={() => { setForm({ direction: 'INCOMING', method: 'CASH' }); setOpen(true); }}>
            <Plus /> {t('payments.newPayment')}
          </Button>
        }
        columns={[
          { key: 'number', label: t('quotations.number'), mobile: 'primary', render: (r) => <span className="font-mono text-sm font-semibold">{r.number}</span> },
          {
            key: 'direction', label: t('payments.direction'),
            render: (r) => <Badge variant={r.direction === 'INCOMING' ? 'success' : 'warning'}>{t(`payments.${r.direction}`)}</Badge>,
          },
          {
            key: 'party', label: `${t('common.client')} / ${t('common.supplier')}`,
            render: (r) =>
              r.clientId ? (
                <EntityLink href={linkTo.client(r.clientId)}>{r.client?.name}</EntityLink>
              ) : (
                r.supplier?.name ?? <span className="text-muted-foreground">—</span>
              ),
          },
          {
            /*
             * A payment settles an invoice, but the order is what staff and
             * customers name out loud, so it leads and the invoice sits under it.
             * Purchase-order payments have no invoice — they link straight to the PO.
             */
            key: 'order', label: t('common.order'),
            render: (r) =>
              r.invoice?.salesOrder ? (
                <div className="leading-tight">
                  <EntityLink href={linkTo.salesOrder(r.invoice.salesOrder.id)} mono>
                    {r.invoice.salesOrder.number}
                  </EntityLink>
                  <div>
                    <EntityLink href={linkTo.invoice(r.invoiceId)} mono className="text-[11px] text-muted-foreground hover:text-primary">
                      {r.invoice.number}
                    </EntityLink>
                  </div>
                </div>
              ) : r.purchaseOrder ? (
                <EntityLink href={linkTo.purchaseOrder(r.purchaseOrder.id)} mono>
                  {r.purchaseOrder.number}
                </EntityLink>
              ) : r.invoice ? (
                <EntityLink href={linkTo.invoice(r.invoiceId)} mono className="text-xs text-muted-foreground">
                  {r.invoice.number}
                </EntityLink>
              ) : (
                <span className="text-muted-foreground">—</span>
              ),
          },
          { key: 'method', label: t('common.method'), render: (r) => t(`payments.${r.method}`) },
          { key: 'paymentDate', label: t('common.date'), render: (r) => fmtDate(r.paymentDate) },
          { key: 'amount', label: t('common.amount'), className: 'text-end', render: (r) => <span className="tabular-nums font-medium">{fmtMoney(r.amount, r.currency)}</span> },
          {
            key: 'actions', label: '',
            render: (r) => (
              <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive" aria-label={t('common.delete')} title={t('common.delete')} onClick={(e) => { e.stopPropagation(); setDeleteTarget(r); }}>
                <Trash2 />
              </Button>
            ),
          },
        ]}
      />

      <Dialog open={open} onOpenChange={(v) => { setOpen(v); setOverBy(0); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('payments.newPayment')}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <Field label={t('payments.direction')}>
              <Select value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value, invoice: null, client: null, supplier: null, purchaseOrder: null })}>
                <option value="INCOMING">{t('payments.INCOMING')}</option>
                <option value="OUTGOING">{t('payments.OUTGOING')}</option>
              </Select>
            </Field>
            <Field label={t('payments.invoice')}>
              <InvoicePicker
                value={form.invoice}
                onChange={(i) => setForm({ ...form, invoice: i })}
                params={{ type: form.direction === 'INCOMING' ? 'SALE' : 'PURCHASE' }}
              />
            </Field>
            {!form.invoice &&
              (form.direction === 'INCOMING' ? (
                <Field label={t('common.client')}>
                  <ClientPicker value={form.client} onChange={(c) => setForm({ ...form, client: c })} />
                </Field>
              ) : (
                <>
                  {/* Unused store credit handed back to a client. */}
                  {!form.supplier && !form.purchaseOrder && (
                    <Field label={t('payments.payBackCredit')}>
                      <ClientPicker value={form.client} onChange={(c) => setForm({ ...form, client: c })} />
                    </Field>
                  )}
                  <Field label={t('common.supplier')}>
                    <SupplierPicker
                      value={form.supplier}
                      onChange={(s) => setForm({ ...form, supplier: s, purchaseOrder: null })}
                    />
                  </Field>
                  {/*
                    Which order the money settles. Optional on purpose — a
                    deposit or a lump settlement of several orders has no one
                    order behind it, and both still count against the
                    supplier's balance. Naming one is what moves that order
                    from unpaid to paid.
                  */}
                  <Field label={t('payments.againstPurchaseOrder')}>
                    <PurchaseOrderPicker
                      value={form.purchaseOrder}
                      onChange={(o) => setForm({ ...form, purchaseOrder: o, supplier: o?.supplier ?? form.supplier })}
                      params={form.supplier ? { supplierId: form.supplier.id } : undefined}
                      placeholder={t('payments.onAccountOption')}
                    />
                  </Field>
                </>
              ))}
            {onAccount && (
              <p className="rounded-md bg-muted p-3 text-sm">
                {t(form.direction === 'OUTGOING' ? 'payments.takenFromCredit' : 'payments.willBeCredit')}
              </p>
            )}
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('common.amount')}>
                <FormattedNumberInput placeholder="0.00" value={form.amount ?? ''} onChange={(e) => { setOverBy(0); setForm({ ...form, amount: e.target.value }); }} />
              </Field>
              <Field label={t('common.method')}>
                <Select value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value })}>
                  {['CASH', 'WHISH', 'OMT', ...(form.invoice && form.direction !== 'OUTGOING' ? ['STORE_CREDIT'] : [])].map((m) => (
                    <option key={m} value={m}>{t(`payments.${m}`)}</option>
                  ))}
                </Select>
              </Field>
              <Field label={t('payments.paymentDate')}>
                <Input type="date" value={form.paymentDate ?? ''} onChange={(e) => setForm({ ...form, paymentDate: e.target.value })} />
              </Field>
              <Field label={t('common.reference')}>
                <Input placeholder={t('ui.exampleCashReceipt102Whish')} value={form.reference ?? ''} onChange={(e) => setForm({ ...form, reference: e.target.value })} />
              </Field>
            </div>
          </div>
          {overBy > 0 && (
            <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm font-medium">
              {t('payments.addRestAsCredit', { amount: fmtMoney(overBy) })}
            </p>
          )}
          <DialogFooter>
            {overBy > 0 ? (
              <>
                <Button variant="outline" onClick={() => setOverBy(0)}>{t('payments.noGoBack')}</Button>
                <Button onClick={() => save(overBy)}>{t('payments.yesAddCredit')}</Button>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
                <Button onClick={() => save()} disabled={!form.amount}>{t('common.save')}</Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(v) => !v && setDeleteTarget(null)}
        requireText={t('common.deleteWord')}
        onConfirm={async () => {
          try {
            await api.delete(`/payments/${deleteTarget.id}`);
            toast.success(t('common.deleted'));
            setRefreshKey((k) => k + 1);
          } catch (e) {
            toast.error(errMsg(e));
          }
        }}
      />
    </div>
  );
}
