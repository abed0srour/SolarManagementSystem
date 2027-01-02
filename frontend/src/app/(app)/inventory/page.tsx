'use client';
import { Warehouse as PageIcon, TriangleAlert, CircleCheck } from 'lucide-react';
import PageHeader from '../../../components/page-header';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { ArrowRightLeft, Plus, PackageMinus, Trash2 } from 'lucide-react';
import { api, errMsg, fmtDate, fmtDateTime } from '../../../lib/api';
import DataTable from '../../../components/data-table';
import StatusChip from '../../../components/status-chip';
import Field from '../../../components/form-field';
import ConfirmDialog from '../../../components/confirm-dialog';
import SerialSelector from '../../../components/serial-selector';
import MoveStockDialog from '../../../components/move-stock-dialog';
import { Select } from '../../../components/ui/select';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Badge } from '../../../components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui/tabs';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import LoadError from '../../../components/load-error';

export default function InventoryPage() {
  const t = useTranslations();
  const [refreshKey, setRefreshKey] = useState(0);
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [lowOnly, setLowOnly] = useState(false);
  const [whOpen, setWhOpen] = useState(false);
  const [deleteWh, setDeleteWh] = useState<any>(null);
  const [form, setForm] = useState<any>({});
  const [writeOffFor, setWriteOffFor] = useState<any>(null);
  const [moveFor, setMoveFor] = useState<any>(null);
  const [woWarehouseId, setWoWarehouseId] = useState('');
  const [woQuantity, setWoQuantity] = useState('');
  const [woSerials, setWoSerials] = useState<string[]>([]);
  const [woReason, setWoReason] = useState('');

  const [whError, setWhError] = useState<unknown>(null);
  const loadWh = () => {
    setWhError(null);
    api.get('/inventory/warehouses').then((r) => setWarehouses(r.data)).catch(setWhError);
  };
  useEffect(() => {
    loadWh();
  }, []);

  const stockedLevels = (row: any) => (row?.stockLevels ?? []).filter((l: any) => Number(l.quantity) > 0);

  const openWriteOff = (row: any) => {
    const levels = stockedLevels(row);
    setWriteOffFor(row);
    setWoWarehouseId(levels.length === 1 ? levels[0].warehouseId : '');
    setWoQuantity('');
    setWoSerials([]);
    setWoReason('');
  };

  const woLevel = stockedLevels(writeOffFor).find((l: any) => l.warehouseId === woWarehouseId);
  const woMax = woLevel ? Number(woLevel.quantity) : 0;
  const woQtyNum = Number(woQuantity) || 0;
  // Quantity on the books with no unit behind it — a slot left by a plain
  // positive adjustment, or by a flow that moved quantity without moving
  // serials. There is no serial to name for these, so the dialog must not ask
  // for one: that is what made drift like this impossible to clear.
  const woUnbacked = Number(woLevel?.unbackedQty ?? 0);
  const woSerialsNeeded = Math.max(0, woQtyNum - woUnbacked);
  const woCanSave =
    !!writeOffFor && !!woWarehouseId && woQtyNum > 0 && woQtyNum <= woMax && woReason.trim().length > 0 &&
    (!writeOffFor?.trackSerials || (woSerials.length >= woSerialsNeeded && woSerials.length <= woQtyNum));

  const doWriteOff = async () => {
    try {
      await api.post('/inventory/write-off', {
        productId: writeOffFor.id,
        warehouseId: woWarehouseId,
        quantity: woQtyNum,
        reason: woReason,
        serialNumbers: writeOffFor.trackSerials ? woSerials : undefined,
      });
      toast.success(t('common.saved'));
      setWriteOffFor(null);
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  const addWarehouse = async () => {
    try {
      await api.post('/inventory/warehouses', { name: form.name, address: form.address || undefined, isDefault: !!form.isDefault });
      toast.success(t('common.saved'));
      setWhOpen(false);
      loadWh();
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader icon={PageIcon} title={t('inventory.title')} subtitle={t('subtitles.inventory')} />

      {!!whError && <LoadError error={whError} onRetry={loadWh} />}

      <Tabs defaultValue="overview">
        <TabsList className="w-full sm:w-auto flex flex-wrap h-auto p-1 gap-1">
          <TabsTrigger value="overview">{t('inventory.overview')}</TabsTrigger>
          <TabsTrigger value="movements">{t('inventory.movements')}</TabsTrigger>
          <TabsTrigger value="serials">{t('inventory.serials')}</TabsTrigger>
          <TabsTrigger value="warehouses">{t('inventory.warehouses')}</TabsTrigger>
        </TabsList>

        <TabsContent value="overview">
          <DataTable
            endpoint="/inventory/overview"
            refreshKey={refreshKey}
            extraParams={{ lowOnly: lowOnly ? 'true' : undefined }}
            filters={
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="h-4 w-4" checked={lowOnly} onChange={(e) => setLowOnly(e.target.checked)} />
                {t('inventory.lowOnly')}
              </label>
            }
            columns={[
              { key: 'sku', label: t('products.sku'), render: (r) => <span className="font-mono text-xs">{r.sku}</span> },
              { key: 'name', label: t('common.name') },
              { key: 'cat', label: t('products.category'), render: (r) => `${r.subCategory?.category?.name} / ${r.subCategory?.name}` },
              {
                key: 'levels', label: t('inventory.warehouses'),
                render: (r) => (
                  <div className="flex flex-wrap gap-1">
                    {(r.stockLevels ?? []).map((l: any) => (
                      <Badge key={l.id} variant="muted">
                        {l.warehouse?.name}: {l.quantity}
                      </Badge>
                    ))}
                  </div>
                ),
              },
              {
                key: 'totalQty', label: t('inventory.onHand'), className: 'text-end',
                render: (r) => (
                  <span className={`inline-flex items-center gap-1 tabular-nums font-semibold ${r.isLow ? 'text-destructive' : 'text-green-600 dark:text-green-400'}`}>
                    {r.isLow ? <TriangleAlert className="h-3.5 w-3.5" /> : <CircleCheck className="h-3.5 w-3.5" />}
                    {r.totalQty}
                  </span>
                ),
              },
              { key: 'lowStockThreshold', label: t('products.lowStockThreshold'), className: 'text-end' },
              {
                key: 'actions', label: '',
                render: (r) => (
                  <div className="flex justify-end">
                    {r.totalQty > 0 && !r.isService && (
                      <Button
                        variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground"
                        title={t('inventory.moveToProduct')}
                        onClick={(e) => { e.stopPropagation(); setMoveFor(r); }}
                      >
                        <ArrowRightLeft />
                      </Button>
                    )}
                    {r.totalQty > 0 && (
                      <Button
                        variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        title={t('inventory.writeOff')}
                        onClick={(e) => { e.stopPropagation(); openWriteOff(r); }}
                      >
                        <PackageMinus />
                      </Button>
                    )}
                  </div>
                ),
              },
            ]}
          />
        </TabsContent>

        <TabsContent value="movements">
          <DataTable
            endpoint="/inventory/movements"
            refreshKey={refreshKey}
            searchable={false}
            columns={[
              { key: 'createdAt', label: t('common.date'), render: (r) => <span className="whitespace-nowrap text-xs">{fmtDateTime(r.createdAt)}</span> },
              {
                key: 'product', label: t('common.product'),
                render: (r) => (
                  <div>
                    {`${r.product?.name} [${r.product?.sku}]`}
                    {r.otherProduct && (
                      <div className="text-xs text-muted-foreground">
                        {t(r.type === 'OUT' ? 'inventory.movedTo' : 'inventory.movedFrom', { name: r.otherProduct })}
                      </div>
                    )}
                  </div>
                ),
              },
              { key: 'type', label: t('inventory.movementType'), render: (r) => <Badge variant="outline">{r.type}</Badge> },
              { key: 'quantity', label: t('common.quantity'), className: 'text-end' },
              { key: 'warehouse', label: t('common.warehouse'), render: (r) => r.toWarehouse ? `${r.warehouse?.name} → ${r.toWarehouse?.name}` : r.warehouse?.name },
              { key: 'reason', label: t('products.reason') },
              { key: 'user', label: t('audit.user'), render: (r) => r.user?.name ?? '—' },
            ]}
          />
        </TabsContent>

        <TabsContent value="serials">
          <DataTable
            endpoint="/inventory/units"
            refreshKey={refreshKey}
            searchable={false}
            filters={<SerialSearch onFound={() => {}} />}
            columns={[
              { key: 'serialNumber', label: t('inventory.serialNumber'), render: (r) => <span className="font-mono text-xs">{r.serialNumber}</span> },
              { key: 'product', label: t('common.product'), render: (r) => `${r.product?.name} [${r.product?.sku}]` },
              { key: 'status', label: t('common.status'), render: (r) => <StatusChip status={r.status} /> },
              { key: 'manufactureDate', label: t('inventory.manufactureDate'), render: (r) => fmtDate(r.manufactureDate) },
              { key: 'warrantyStartDate', label: t('inventory.startDay'), render: (r) => fmtDate(r.warrantyStartDate) },
              { key: 'warrantyEndDate', label: t('warranty.warrantyEnd'), render: (r) => fmtDate(r.warrantyEndDate) },
            ]}
          />
        </TabsContent>

        <TabsContent value="warehouses">
          <div className="rounded-lg border bg-card">
            <div className="flex justify-end border-b p-3">
              <Button onClick={() => { setForm({}); setWhOpen(true); }}>
                <Plus /> {t('inventory.newWarehouse')}
              </Button>
            </div>
            <div className="divide-y">
              {warehouses.map((w) => (
                <div key={w.id} className="flex items-center gap-3 p-3">
                  <span className="font-medium">{w.name}</span>
                  {w.isDefault && <Badge>{t('inventory.default')}</Badge>}
                  <span className="text-sm text-muted-foreground">{w.address}</span>
                  <div className="flex-1" />
                  {/* The default warehouse and the last one standing cannot be
                      removed — the server enforces both, so no button here. */}
                  {!w.isDefault && warehouses.length > 1 && (
                    <Button
                      variant="ghost" size="icon"
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      onClick={() => setDeleteWh(w)}
                      title={t('common.delete')}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </TabsContent>
      </Tabs>

      {moveFor && (
        <MoveStockDialog
          key={moveFor.id}
          row={moveFor}
          onClose={() => setMoveFor(null)}
          onSaved={() => { setMoveFor(null); setRefreshKey((k) => k + 1); }}
        />
      )}

      {/* Write off dialog */}
      <Dialog open={!!writeOffFor} onOpenChange={(v) => !v && setWriteOffFor(null)}>
        <DialogContent wide={!!writeOffFor?.trackSerials}>
          <DialogHeader><DialogTitle>{t('inventory.writeOff')}</DialogTitle></DialogHeader>
          {writeOffFor && (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">{t('inventory.writeOffHint')}</p>
              <div className="text-sm">
                <span className="font-medium">{writeOffFor.name}</span>{' '}
                <span className="font-mono text-xs text-muted-foreground">{writeOffFor.sku}</span>
              </div>
              <Field label={t('common.warehouse')}>
                <Select value={woWarehouseId} onChange={(e) => { setWoWarehouseId(e.target.value); setWoSerials([]); }}>
                  <option value="">—</option>
                  {stockedLevels(writeOffFor).map((l: any) => (
                    <option key={l.warehouseId} value={l.warehouseId}>
                      {l.warehouse?.name} — {t('inventory.available', { quantity: l.quantity })}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t('inventory.quantityToRemove')} hint={woWarehouseId ? t('inventory.available', { quantity: woMax }) : undefined}>
                <Input
                  type="number" step="0.001" min={0} max={woMax || undefined}
                  placeholder="0"
                  value={woQuantity}
                  onChange={(e) => { setWoQuantity(e.target.value); setWoSerials([]); }}
                  disabled={!woWarehouseId}
                />
              </Field>
              {writeOffFor.trackSerials && woWarehouseId && woUnbacked > 0 && (
                <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
                  {t('inventory.unbackedQtyHint', { quantity: woUnbacked })}
                </p>
              )}
              {writeOffFor.trackSerials && woWarehouseId && woQtyNum > 0 && woSerialsNeeded > 0 && (
                <div>
                  <div className="mb-1.5 text-sm font-medium">{t('inventory.selectSerialsToRemove', { count: woSerialsNeeded })}</div>
                  <SerialSelector
                    productId={writeOffFor.id}
                    required={woSerialsNeeded}
                    value={woSerials}
                    onChange={setWoSerials}
                    params={{ warehouseId: woWarehouseId }}
                  />
                </div>
              )}
              <Field label={t('products.reason')}>
                <Input placeholder={t('ui.examplePhysicalCountFound0')} value={woReason} onChange={(e) => setWoReason(e.target.value)} />
              </Field>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setWriteOffFor(null)}>{t('common.cancel')}</Button>
            <Button variant="destructive" onClick={doWriteOff} disabled={!woCanSave}>{t('inventory.writeOff')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Warehouse dialog */}
      <Dialog open={whOpen} onOpenChange={setWhOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('inventory.newWarehouse')}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <Field label={t('common.name')}>
              <Input placeholder={t('ui.exampleMainWarehouse')} value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label={t('common.address')}>
              <Input placeholder={t('ui.exampleBeirutIndustrialZone')} value={form.address ?? ''} onChange={(e) => setForm({ ...form, address: e.target.value })} />
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="h-4 w-4" checked={!!form.isDefault} onChange={(e) => setForm({ ...form, isDefault: e.target.checked })} />
              {t('inventory.default')}
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setWhOpen(false)}>{t('common.cancel')}</Button>
            <Button onClick={addWarehouse} disabled={!form.name}>{t('common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!deleteWh}
        onOpenChange={(o) => !o && setDeleteWh(null)}
        requireText={t('common.deleteWord')}
        usagePath={deleteWh ? `/inventory/warehouses/${deleteWh.id}/usage` : undefined}
        onConfirm={async () => {
          try {
            const { data } = await api.delete(`/inventory/warehouses/${deleteWh.id}`);
            toast.success(data?.mode === 'PURGED' ? t('common.purgedToast') : t('common.archivedToast'));
            loadWh();
            setRefreshKey((k) => k + 1);
          } catch (e) {
            toast.error(errMsg(e));
          }
        }}
      />
    </div>
  );
}

function SerialSearch({ onFound }: { onFound: (unit: any) => void }) {
  const t = useTranslations();
  const [serial, setSerial] = useState('');
  const [result, setResult] = useState<any>(null);
  const [open, setOpen] = useState(false);

  const lookup = async () => {
    try {
      const { data } = await api.get(`/inventory/units/serial/${encodeURIComponent(serial.trim())}`);
      setResult(data);
      setOpen(true);
    } catch (e) {
      toast.error(errMsg(e));
    }
  };

  return (
    <>
      <div className="flex gap-2">
        <Input dir="ltr" className="w-48" placeholder={t('inventory.serialLookup')} value={serial} onChange={(e) => setSerial(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && serial && lookup()} />
        <Button variant="outline" onClick={lookup} disabled={!serial.trim()}>
          {t('inventory.serialLookup')}
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>{result?.serialNumber}</DialogTitle></DialogHeader>
          {result && (
            <div className="space-y-2 text-sm">
              <div><span className="text-muted-foreground">{t('common.product')}: </span>{result.product?.name} [{result.product?.sku}]</div>
              <div className="flex items-center gap-2"><span className="text-muted-foreground">{t('common.status')}: </span><StatusChip status={result.status} /></div>
              <div><span className="text-muted-foreground">{t('common.warehouse')}: </span>{result.warehouse?.name ?? '—'}</div>
              <div><span className="text-muted-foreground">{t('payments.invoice')}: </span>{result.invoice?.number ?? '—'} {result.invoice?.client?.name ? `(${result.invoice.client.name})` : ''}</div>
              <div><span className="text-muted-foreground">{t('warranty.warrantyEnd')}: </span>{fmtDate(result.warrantyEndDate)}</div>
              {result.warrantyClaims?.length > 0 && (
                <div>
                  <span className="text-muted-foreground">{t('warranty.claims')}: </span>
                  {result.warrantyClaims.map((c: any) => c.number).join(', ')}
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
