'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { ArrowLeft, PenLine, Receipt, Wrench } from 'lucide-react';
import { api, errMsg, isNotFound, fmtMoney } from '../lib/api';
import { getClaims } from '../lib/auth';
import { cn } from '../lib/utils';
import { invalidateCache } from '../lib/cache';
import { stashPendingSerials, type ScannedUnit } from '../lib/scan-handoff';
import { confirmLeave, useUnsentScans } from '../lib/unsent-scans';
import ConfirmDialog from './confirm-dialog';
import Field from './form-field';
import LineItemsEditor, { LineItem, addCustomLine, addProductLine, belowCostLines, belowCostLoss, emptyLine, hasInvalidLine, linesFromStored, toItemsPayload } from './line-items-editor';
import { ClientPicker, WarehousePicker } from './entity-picker';
import QuickServiceDialog from './quick-service-dialog';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Input } from './ui/input';
import { FormattedNumberInput } from './ui/formatted-number-input';
import { Select } from './ui/select';
import { Skeleton } from './ui/skeleton';
import LoadError from './load-error';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card className="overflow-hidden">
      <div className="border-b bg-muted/40 px-4 py-2.5">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      </div>
      <div className="p-4">{children}</div>
    </Card>
  );
}

interface Props {
  /** Editing an existing order. Omit to create. */
  orderId?: string;
  /** Pre-select this client and lock the picker — used by /clients/[id]/new-order. */
  lockedClientId?: string;
  /** Where to go after saving or cancelling. */
  returnTo?: string;
  /**
   * Lines to start from, used by the scan-to-order flow. Create mode only — an
   * existing order loads its own lines and must not be overwritten.
   */
  initialLines?: LineItem[];
  /** The warehouse the scanned goods are in. */
  initialWarehouseId?: string;
  /** Units scanned to build this order; their serials are remembered for confirm. */
  scannedUnits?: ScannedUnit[];
}

/**
 * Full-page create/edit form for a sales order.
 *
 * Replaces the old modal so the line-item table has room to breathe — each row
 * now carries its own unit price and discount, which is cramped in a dialog.
 */
export default function SalesOrderForm({
  orderId,
  lockedClientId,
  returnTo = '/sales-orders',
  initialLines,
  scannedUnits,
  initialWarehouseId,
}: Props) {
  const t = useTranslations();
  const router = useRouter();
  const editing = Boolean(orderId);

  const [form, setForm] = useState<any>({ client: null, warehouse: null, discountType: '', discountValue: 0, shippingFee: 0, notes: '', showSubItemsOnInvoice: false, isOpenInvoice: false });
  // Seeded directly rather than in an effect: an effect would flash the empty
  // row first, and would overwrite anything edited before it ran.
  const [lines, setLines] = useState<LineItem[]>(
    !orderId && initialLines?.length ? initialLines : [emptyLine()],
  );
  const [existing, setExisting] = useState<any>(null);
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [loading, setLoading] = useState(Boolean(orderId || lockedClientId));
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [lossConfirmOpen, setLossConfirmOpen] = useState(false);
  const [canAddService, setCanAddService] = useState(false);
  const [serviceOpen, setServiceOpen] = useState(false);
  const [canAddCustom, setCanAddCustom] = useState(false);

  // Services and custom items are for admins and managers. This only decides
  // which buttons to show; the API enforces both itself.
  useEffect(() => {
    let cancelled = false;
    getClaims().then((claims) => {
      if (cancelled || !claims) return;
      // An empty list means "the role's defaults", which include catalog.write.
      const { appRole, permissions } = claims;
      setCanAddCustom(['ADMIN', 'MANAGER'].includes(appRole));
      setCanAddService(
        ['ADMIN', 'MANAGER'].includes(appRole) && (!permissions.length || permissions.includes('catalog.write')),
      );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Load warehouses. If exactly 1 exists, auto-assign it on new orders.
  useEffect(() => {
    let cancelled = false;
    api
      .get('/inventory/warehouses')
      .then((r) => {
        if (cancelled) return;
        const list: any[] = Array.isArray(r.data) ? r.data : (r.data.items ?? []);
        setWarehouses(list);
        const scanned = list.find((w) => w.id === initialWarehouseId);
        if (!orderId && (scanned || list.length === 1)) {
          setForm((f: any) => ({ ...f, warehouse: scanned ?? list[0] }));
        }
      })
      .catch((e) => toast.error(errMsg(e)));
    return () => {
      cancelled = true;
    };
  }, [orderId, initialWarehouseId]);

  // Pre-fill the client when creating from a client's page.
  useEffect(() => {
    if (!lockedClientId || orderId) return;
    let cancelled = false;
    api
      .get(`/clients/${lockedClientId}/brief`)
      .then((r) => !cancelled && setForm((f: any) => ({ ...f, client: r.data })))
      .catch((e) => !cancelled && (isNotFound(e) ? setNotFound(true) : setLoadError(e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [lockedClientId, orderId]);

  useEffect(() => {
    if (!orderId) return;
    let cancelled = false;
    api
      .get(`/sales-orders/${orderId}`)
      .then((r) => {
        if (cancelled) return;
        const data = r.data;
        setExisting(data);
        setForm({
          client: data.client,
          warehouse: data.warehouse,
          discountType: data.discountType ?? '',
          discountValue: Number(data.discountValue),
          shippingFee: Number(data.shippingFee),
          notes: data.notes ?? '',
          showSubItemsOnInvoice: Boolean(data.showSubItemsOnInvoice),
          isOpenInvoice: Boolean(data.isOpenInvoice),
        });
        setLines(linesFromStored(data.items ?? [], { custom: true }));
      })
      .catch((e) => !cancelled && (isNotFound(e) ? setNotFound(true) : setLoadError(e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [orderId]);

  // Scanned serials are only kept once the new order is saved.
  useUnsentScans(!editing && Boolean(scannedUnits?.length) && lines.some((l) => l.product), t('common.unsentScans'));

  /**
   * Saving a below-cost order asks first.
   *
   * The editor already marks those lines in red, but a red caption is easy to
   * miss on a long order and the price is often typed as a round number without
   * checking it against cost. The confirmation names the products and the money
   * being given away, so the loss is a decision rather than a slip.
   */
  const attemptSave = () => {
    if (!form.client) {
      toast.error(t('orders.selectClient'));
      return;
    }
    const effectiveWarehouse = form.warehouse || (warehouses.length === 1 ? warehouses[0] : null);
    if (!effectiveWarehouse) {
      toast.error(t('orders.selectWarehouse'));
      return;
    }
    const payloadItems = toItemsPayload(lines);
    if (payloadItems.length === 0) {
      toast.error(t('orders.addAtLeastOneProduct'));
      return;
    }
    if (hasInvalidLine(lines)) {
      toast.error(t('orders.invalidLinesError'));
      return;
    }
    if (belowCostLines(lines).length > 0) setLossConfirmOpen(true);
    else void save();
  };

  const save = async () => {
    setSaving(true);
    try {
      const effectiveWarehouse = form.warehouse || (warehouses.length === 1 ? warehouses[0] : null);
      // An emptied field is sent as null so an edit removes the old value.
      const empty = editing ? null : undefined;
      const payload = {
        clientId: form.client?.id,
        warehouseId: effectiveWarehouse?.id,
        discountType: form.discountType || empty,
        discountValue: form.discountType ? (Number(form.discountValue) || 0) : undefined,
        shippingFee: Number(form.shippingFee) || 0,
        showSubItemsOnInvoice: Boolean(form.showSubItemsOnInvoice),
        isOpenInvoice: Boolean(form.isOpenInvoice),
        notes: form.notes || empty,
        items: toItemsPayload(lines),
      };
      // The server refuses the save if the order changed since it was opened.
      if (editing) await api.patch(`/sales-orders/${orderId}`, { ...payload, version: existing?.version });
      else {
        const { data: created } = await api.post('/sales-orders', payload);
        // Remember which units were scanned, but only those still on the order
        // after any edits to the lines.
        if (created?.id && scannedUnits?.length) {
          const onOrder = new Set(lines.map((l) => l.product?.id).filter(Boolean));
          stashPendingSerials(created.id, scannedUnits.filter((u) => onOrder.has(u.productId)));
        }
      }
      // An order moves stock and touches the client's balance.
      invalidateCache('sales-orders', 'products', 'clients', 'inventory');
      toast.success(t('common.saved'));
      if (scannedUnits?.length) router.replace(returnTo);
      else router.push(returnTo);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (loadError) return <LoadError error={loadError} />;

  if (notFound) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed py-16 text-center">
        <p className="text-sm font-medium">{t('common.noRecords')}</p>
        <Button variant="outline" onClick={() => router.push(returnTo)}>
          <ArrowLeft className="rtl:rotate-180" /> {t('common.cancel')}
        </Button>
      </div>
    );
  }

  // Confirmed orders have already moved stock; editing them is not allowed —
  // an open invoice included, once it has been closed and billed.
  const locked = editing && existing && existing.status !== 'PENDING';
  /** A tab still being added to: editable now, and saying so is the point. */
  const openTab = Boolean(form.isOpenInvoice) && !locked;

  return (
    <div className="space-y-4">
      <Section title={t('orders.newSalesOrder')}>
        <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2 md:grid-cols-4">
          <Field label={t('common.client')} className="md:col-span-2">
            {lockedClientId ? (
              // Fixed by the route — changing it here would contradict the URL.
              <Input value={form.client?.name ?? ''} disabled />
            ) : (
              <ClientPicker allowCreate value={form.client} onChange={(c) => setForm({ ...form, client: c })} placeholder={t('clients.selectClient')} />
            )}
          </Field>
          <Field label={t('common.warehouse')} className="md:col-span-2">
            {warehouses.length === 1 && !editing ? (
              <Input
                value={form.warehouse?.name || warehouses[0]?.name || ''}
                disabled
                className="bg-muted/40 font-medium cursor-not-allowed"
              />
            ) : (
              <WarehousePicker
                value={form.warehouse}
                onChange={(w) => setForm({ ...form, warehouse: w })}
                placeholder={t('inventory.selectWarehouse')}
              />
            )}
          </Field>
          <Field label={`${t('common.discount')} (${t('common.total')})`}>
            <Select value={form.discountType ?? ''} onChange={(e) => setForm({ ...form, discountType: e.target.value })}>
              <option value="">{t('common.none')}</option>
              <option value="PERCENT">{t('common.percent')}</option>
              <option value="FIXED">{t('common.fixed')}</option>
            </Select>
          </Field>
          {form.discountType && (
            <Field label={t('common.discount')}>
              <FormattedNumberInput
                placeholder="0.00"
                value={form.discountValue ?? ''}
                onChange={(e) => setForm({ ...form, discountValue: e.target.value })}
              />
            </Field>
          )}
          <Field label={t('common.shipping')}>
            <FormattedNumberInput
              placeholder="0.00"
              value={form.shippingFee ?? ''}
              onChange={(e) => setForm({ ...form, shippingFee: e.target.value })}
            />
          </Field>
          <Field label={t('common.notes')}>
            <Input
              placeholder={t('quotations.notesPlaceholder')}
              value={form.notes ?? ''}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
            />
          </Field>
        </div>

        {/*
          Open invoice.

          Kept beside the order's own details rather than down by the save
          button, because it changes what saving *means*: an ordinary order is
          a priced decision, a tab is something the counter will come back to.
          Hidden once the order is locked — the choice no longer exists then,
          and a dead checkbox invites someone to try.
        */}
        {!locked && (
          <label
            className={cn(
              'mt-4 flex w-fit cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2 text-sm transition-colors',
              openTab ? 'border-amber-500/40 bg-amber-500/10' : 'bg-muted/30 hover:bg-muted/60',
            )}
          >
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-primary"
              checked={Boolean(form.isOpenInvoice)}
              onChange={(e) => setForm({ ...form, isOpenInvoice: e.target.checked })}
            />
            <span className="flex flex-col gap-0.5">
              <span className="flex items-center gap-1.5 font-medium">
                <Receipt className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                {t('orders.openInvoice')}
              </span>
              <span className="text-xs text-muted-foreground">{t('orders.openInvoiceHint')}</span>
            </span>
          </label>
        )}
      </Section>

      <Section title={t('common.items')}>
        <LineItemsEditor
          lines={lines}
          onChange={setLines}
          lockCustom={!canAddCustom}
          actions={
            !locked && (
              <>
                {canAddService && (
                  <Button type="button" variant="outline" size="sm" onClick={() => setServiceOpen(true)}>
                    <Wrench /> {t('orders.newService')}
                  </Button>
                )}
                {canAddCustom && (
                  <Button type="button" variant="outline" size="sm" onClick={() => setLines(addCustomLine)}>
                    <PenLine /> {t('orders.customItem')}
                  </Button>
                )}
              </>
            )
          }
        />
        {/* Only meaningful once a bundle exists — otherwise there is nothing to itemise. */}
        {lines.some((l) => l.isComposite) && (
          <label className="mt-4 flex w-fit cursor-pointer items-center gap-2.5 rounded-md border bg-muted/30 px-3 py-2 text-sm transition-colors hover:bg-muted/60">
            <input
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={Boolean(form.showSubItemsOnInvoice)}
              onChange={(e) => setForm({ ...form, showSubItemsOnInvoice: e.target.checked })}
            />
            <span>{t('orders.showSubItemsOnInvoice')}</span>
            <span className="text-xs text-muted-foreground">{t('orders.showSubItemsHint')}</span>
          </label>
        )}
      </Section>

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 rounded-lg border bg-card/90 px-4 py-3 backdrop-blur shadow-sm">
        {locked && <span className="me-auto text-sm text-muted-foreground">{t('orders.onlyPendingEditable')}</span>}
        {/* The one thing worth saying at the point of saving a tab: this is
            not the final bill, and confirming it later is what makes it one. */}
        {!locked && openTab && (
          <span className="me-auto text-sm text-amber-600 dark:text-amber-400">{t('orders.openInvoiceSaveHint')}</span>
        )}
        <Button variant="outline" onClick={() => confirmLeave() && router.push(returnTo)} disabled={saving}>
          {t('common.cancel')}
        </Button>
        <Button onClick={attemptSave} disabled={saving || !!locked}>
          {saving ? t('common.loading') : t('common.save')}
        </Button>
      </div>

      <ConfirmDialog
        open={lossConfirmOpen}
        onOpenChange={setLossConfirmOpen}
        title={t('orders.belowCostTitle')}
        description={t('orders.belowCostWarning', {
          items: belowCostLines(lines).map((l) => l.product?.name ?? l.description).join(', '),
          loss: fmtMoney(belowCostLoss(lines)),
        })}
        onConfirm={save}
      />

      <QuickServiceDialog
        open={serviceOpen}
        onOpenChange={setServiceOpen}
        onCreated={(product) => setLines((current) => addProductLine(current, product))}
      />
    </div>
  );
}
