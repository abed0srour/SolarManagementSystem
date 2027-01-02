'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { api, errMsg, fmtMoney } from '../lib/api';
import { invalidateCache } from '../lib/cache';
import { useSingleFlight } from '../lib/use-single-flight';
import { ProductPicker } from './entity-picker';
import Field from './form-field';
import LoadError from './load-error';
import SerialSelector from './serial-selector';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Select } from './ui/select';

interface Props {
  /** A row of the stock overview: the product giving the stock. */
  row: any;
  onClose: () => void;
  onSaved: () => void;
}

const levelAt = (product: any, warehouseId: string) =>
  Number((product?.stockLevels ?? []).find((l: any) => l.warehouseId === warehouseId)?.quantity ?? 0);
/** Stock is kept to three decimals; 0.1 + 0.2 must not show as 0.30000000000000004. */
const qty = (n: number) => String(Math.round(n * 1000) / 1000);

/** Move stock from one product to another, e.g. 645W panels that will be sold as 650W. */
export default function MoveStockDialog({ row, onClose, onSaved }: Props) {
  const t = useTranslations();
  const stocked = (row.stockLevels ?? []).filter((l: any) => Number(l.quantity) > 0);
  const [warehouseId, setWarehouseId] = useState<string>(stocked.length === 1 ? stocked[0].warehouseId : '');
  const [picked, setPicked] = useState<any>(null);
  const [from, setFrom] = useState<any>(null);
  const [to, setTo] = useState<any>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [quantity, setQuantity] = useState('');
  const [serials, setSerials] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [saving, once] = useSingleFlight();

  // Costs and counts as they are now, not as they were when a list was loaded.
  const pickedId = picked?.id as string | undefined;
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setTo(null);
    Promise.all([api.get(`/products/${row.id}`), pickedId ? api.get(`/products/${pickedId}`) : null])
      .then(([a, b]) => {
        if (cancelled) return;
        setFrom(a!.data);
        setTo(b?.data ?? null);
      })
      .catch((e) => !cancelled && setLoadError(e));
    return () => {
      cancelled = true;
    };
  }, [row.id, pickedId, attempt]);

  const level = stocked.find((l: any) => l.warehouseId === warehouseId);
  const max = from && warehouseId ? levelAt(from, warehouseId) : Number(level?.quantity ?? 0);
  const count = Number(quantity) || 0;
  // Quantity with no serial recorded has none to choose.
  const needed = row.trackSerials ? Math.max(0, count - Number(level?.unbackedQty ?? 0)) : 0;

  const problem = !to
    ? null
    : to.id === row.id
      ? t('inventory.moveSameProduct')
      : to.isService
        ? t('inventory.moveService')
        : !!to.trackSerials !== !!row.trackSerials
          ? t('inventory.moveSerialsDiffer')
          : null;

  const ready =
    !!from && !!to && !problem && !!warehouseId && count > 0 && count <= max && reason.trim().length >= 2 &&
    (!row.trackSerials || (serials.length >= needed && serials.length <= count));

  const save = () => once(async () => {
    try {
      await api.post('/inventory/move-to-product', {
        fromProductId: row.id,
        toProductId: to.id,
        warehouseId,
        quantity: count,
        reason: reason.trim(),
        serialNumbers: row.trackSerials ? serials : undefined,
      });
      invalidateCache('inventory', 'products');
      toast.success(t('common.saved'));
      onSaved();
    } catch (e) {
      toast.error(errMsg(e));
    }
  });

  const fromCost = Number(from?.costPrice ?? 0);
  const toCost = Number(to?.costPrice ?? 0);
  const valueChange = Math.round(count * (toCost - fromCost) * 100) / 100;

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent wide={!!row.trackSerials}>
        <DialogHeader>
          <DialogTitle>{t('inventory.moveToProduct')}</DialogTitle>
          <DialogDescription>{t('inventory.moveHint')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="text-sm">
            <span className="text-muted-foreground">{t('inventory.moveFrom')}: </span>
            <span className="font-medium">{row.name}</span>{' '}
            <span dir="ltr" className="font-mono text-xs text-muted-foreground">{row.sku}</span>
          </div>
          <Field label={t('common.warehouse')}>
            <Select value={warehouseId} onChange={(e) => { setWarehouseId(e.target.value); setSerials([]); }}>
              <option value="">—</option>
              {stocked.map((l: any) => (
                <option key={l.warehouseId} value={l.warehouseId}>
                  {l.warehouse?.name} — {t('inventory.available', { quantity: l.quantity })}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('inventory.moveTo')} hint={problem ? <span className="text-destructive">{problem}</span> : undefined}>
            <ProductPicker value={picked} onChange={setPicked} />
          </Field>
          <Field label={t('common.quantity')} hint={warehouseId ? t('inventory.available', { quantity: qty(max) }) : undefined}>
            <Input
              type="number" min={0} max={max || undefined} step={row.trackSerials ? 1 : 0.001}
              placeholder="0"
              value={quantity}
              disabled={!warehouseId}
              onChange={(e) => { setQuantity(e.target.value); setSerials([]); }}
            />
          </Field>
          {row.trackSerials && warehouseId && needed > 0 && count <= max && (
            <div>
              <div className="mb-1.5 text-sm font-medium">{t('inventory.moveSerials', { count: needed })}</div>
              <SerialSelector productId={row.id} required={needed} value={serials} onChange={setSerials} params={{ warehouseId }} />
            </div>
          )}
          <Field label={t('products.reason')}>
            <Input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>

          {!!loadError && <LoadError error={loadError} onRetry={() => setAttempt((n) => n + 1)} />}
          {from && to && !problem && warehouseId && count > 0 && count <= max && (
            <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-sm">
              {[
                { product: from, after: max - count },
                { product: to, after: levelAt(to, warehouseId) + count },
              ].map(({ product, after }) => (
                <div key={product.id} className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="font-medium">{product.name}</span>
                  <span className="tabular-nums" dir="ltr">
                    {qty(levelAt(product, warehouseId))} → <strong>{qty(after)}</strong>
                    <span className="ms-2 text-xs text-muted-foreground">@ {fmtMoney(product.costPrice)}</span>
                  </span>
                </div>
              ))}
              <p className="text-xs text-muted-foreground">{t('inventory.moveCost', { cost: fmtMoney(toCost) })}</p>
              {valueChange !== 0 && (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  {t('inventory.moveValueChange', { amount: `${valueChange > 0 ? '+' : ''}${fmtMoney(valueChange)}` })}
                </p>
              )}
              {toCost === 0 && <p className="text-xs font-medium text-destructive">{t('inventory.moveNoCost')}</p>}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>{t('common.cancel')}</Button>
          <Button onClick={save} disabled={!ready || saving}>{saving ? t('common.loading') : t('common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
