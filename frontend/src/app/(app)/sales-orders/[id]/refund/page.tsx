'use client';
import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Undo2, CheckSquare, ListPlus, Plus, Trash2 } from 'lucide-react';
import { api, errMsg, fmtMoney } from '../../../../../lib/api';
import { sendOnce } from '../../../../../lib/pay-once';
import StatusChip from '../../../../../components/status-chip';
import SerialPicker from '../../../../../components/serial-picker';
import Field from '../../../../../components/form-field';
import { Button } from '../../../../../components/ui/button';
import { Input } from '../../../../../components/ui/input';
import { FormattedNumberInput } from '../../../../../components/ui/formatted-number-input';
import { Select } from '../../../../../components/ui/select';
import { Textarea } from '../../../../../components/ui/textarea';
import { Card, CardContent, CardHeader, CardTitle } from '../../../../../components/ui/card';
import { Skeleton } from '../../../../../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../../../components/ui/table';
import LoadError from '../../../../../components/load-error';

interface RefundLine {
  productId: string;
  qty: number | string;
  condition: string;
  serials: string[];
}

/** What a line is matched by: its product, or for a custom item its name. */
const lineKey = (i: any): string => i.productId ?? `custom:${i.description}`;
const lineName = (i: any): string => i.product?.name ?? i.description;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** The part of each line's price that was really paid, as the server works it out. */
const paidShare = (order: any) => {
  const lines = order.items.filter((i: any) => !i.parentItemId).reduce((s: number, i: any) => s + Number(i.lineTotal), 0);
  return lines ? Math.max(0, Number(order.total) - Number(order.shippingFee)) / lines : 1;
};

/** Every sold unit of the order: the list answers 200 at a time. */
async function allSoldUnits(salesOrderId: string): Promise<any[]> {
  const all: any[] = [];
  for (let page = 1; ; page++) {
    const { data } = await api.get('/inventory/units', { params: { salesOrderId, status: 'SOLD', page, pageSize: 200 } });
    all.push(...(data.items ?? []));
    if ((data.items ?? []).length < 200) return all;
  }
}

export default function OrderRefundPage() {
  const t = useTranslations();
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [so, setSo] = useState<any>(null);
  const [mode, setMode] = useState<'WHOLE' | 'ITEMS'>('ITEMS');
  const [lines, setLines] = useState<RefundLine[]>([]);
  const [wholeCond, setWholeCond] = useState<Record<string, string>>({});
  const [soldSerials, setSoldSerials] = useState<Record<string, string[]>>({});
  const [refunded, setRefunded] = useState<Record<string, number>>({});
  const [refundedValue, setRefundedValue] = useState<Record<string, number>>({});
  const [form, setForm] = useState<any>({ reason: 'OTHER', method: 'CASH', notes: '' });
  const [busy, setBusy] = useState(false);

  const [loadError, setLoadError] = useState<unknown>(null);

  /*
   * All or nothing. Without the sold serial numbers a refund would restock the
   * goods and leave the serials marked sold, so the page waits for everything.
   */
  const load = useCallback(() => {
    setLoadError(null);
    (async () => {
      const { data: order } = await api.get(`/sales-orders/${params.id}`);
      const [units, rf] = await Promise.all([
        allSoldUnits(order.id),
        api.get('/refunds', { params: { salesOrderId: order.id, pageSize: 200 } }),
      ]);
      // Sold serial units of this order, grouped by product (used for whole-order refunds)
      const grouped: Record<string, string[]> = {};
      for (const u of units) (grouped[u.productId] ??= []).push(u.serialNumber);
      // Quantities already refunded on this order (any non-rejected refund)
      const done: Record<string, number> = {};
      const value: Record<string, number> = {};
      for (const ref of rf.data.items ?? []) {
        if (ref.status === 'REJECTED') continue;
        for (const it of ref.items ?? []) {
          done[lineKey(it)] = (done[lineKey(it)] ?? 0) + it.quantity;
          value[lineKey(it)] = (value[lineKey(it)] ?? 0) + it.quantity * Number(it.unitPrice);
        }
      }
      setSoldSerials(grouped);
      setRefunded(done);
      setRefundedValue(value);
      setWholeCond(Object.fromEntries(order.items.map((i: any) => [lineKey(i), 'RESELLABLE'])));
      setSo(order);
    })().catch(setLoadError);
  }, [params.id]);
  useEffect(load, [load]);

  // How much of the refund clears debt and how much goes back to the client.
  const [money, setMoney] = useState<{ handBack: number } | null>(null);
  const [previewTotal, setPreviewTotal] = useState(0);
  const orderId = so?.id;
  useEffect(() => {
    setMoney(null);
    if (!orderId || previewTotal <= 0) return;
    let stale = false;
    api
      .get('/refunds/preview', { params: { salesOrderId: orderId, amount: previewTotal } })
      .then((r) => !stale && setMoney(r.data))
      .catch((e) => !stale && toast.error(errMsg(e)));
    return () => {
      stale = true;
    };
  }, [orderId, previewTotal]);

  if (!so && loadError) return <LoadError error={loadError} onRetry={load} />;

  if (!so)
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-64" />
      </div>
    );

  const itemByProduct = (productId: string) => so.items.find((i: any) => lineKey(i) === productId);

  // The same product can be on several order lines, at different prices. What
  // was refunded before is taken off those lines in turn, leaving what each has.
  const consumed: Record<string, number> = { ...refunded };
  const orderLines: any[] = so.items.map((i: any) => {
    const used = Math.min(i.quantity, consumed[lineKey(i)] ?? 0);
    consumed[lineKey(i)] = (consumed[lineKey(i)] ?? 0) - used;
    return { ...i, left: i.quantity - used };
  });
  // What one unit cost the client, after the line's and the order's discounts.
  const share = paidShare(so);
  const paidPrice = (i: any) => round2((Number(i.lineTotal) / Number(i.quantity)) * share);

  // One entry per product, for the picker.
  const products: any[] = so.items.filter((i: any) => itemByProduct(lineKey(i)) === i);
  const refundableQty = (productId: string) =>
    orderLines.filter((i) => lineKey(i) === productId).reduce((s, i) => s + i.left, 0);

  /** The serialised products inside a bundle line, with how many of each one bundle holds. */
  const serialParts = (i: any): any[] =>
    i.isComposite ? (i.subItems ?? []).filter((s: any) => s.productId && s.product?.trackSerials) : [];

  /** Spread a returned quantity over the order lines holding it, each at its own price. */
  const allocate = (productId: string, qty: number, condition: string, serials: string[]) => {
    let wanted = qty;
    let taken = 0;
    const used = new Set<string>();
    return orderLines
      .filter((i) => lineKey(i) === productId && i.left > 0)
      .flatMap((i) => {
        const quantity = Math.min(i.left, wanted);
        if (quantity <= 0) return [];
        wanted -= quantity;
        let picked: string[];
        if (i.isComposite) {
          picked = serialParts(i).flatMap((part) => {
            const found = serials
              .filter((s) => !used.has(s) && soldSerials[part.productId]?.includes(s))
              .slice(0, Number(part.quantity) * quantity);
            found.forEach((s) => used.add(s));
            return found;
          });
        } else {
          picked = serials.slice(taken, taken + quantity);
          taken += quantity;
          picked.forEach((s) => used.add(s));
        }
        return [{
          lineId: i.id as string,
          // `productId` holds the line's key, which for a custom item is not an id.
          productId: (i.productId ?? undefined) as string | undefined,
          description: (i.productId ? undefined : i.description) as string | undefined,
          quantity,
          unitPrice: paidPrice(i),
          condition,
          serialNumbers: picked.length ? picked : undefined,
        }];
      });
  };

  const usedProducts = lines.map((l) => l.productId);
  const availableProducts = products.filter((i: any) => !usedProducts.includes(lineKey(i)) && refundableQty(lineKey(i)) > 0);

  const setLine = (idx: number, patch: Partial<RefundLine>) =>
    setLines((prev) => prev.map((l, j) => (j === idx ? { ...l, ...patch } : l)));

  const addLine = () => {
    const first = availableProducts[0];
    if (!first) return;
    setLines((prev) => [...prev, { productId: lineKey(first), qty: soldSerials[first.productId]?.length ? 0 : 1, condition: 'RESELLABLE', serials: [] }]);
  };

  // A product can be on its own line and inside a bundle, so each serial is handed out once.
  const wholeOrder = () => {
    const given = new Set<string>();
    return products.flatMap((i: any) => {
      const ids: string[] = i.isComposite
        ? serialParts(i).map((s) => s.productId)
        : i.product?.trackSerials ? [i.productId] : [];
      const serials = [...new Set(ids)].flatMap((id) => soldSerials[id] ?? []).filter((s) => !given.has(s));
      const allocated = allocate(lineKey(i), refundableQty(lineKey(i)), wholeCond[lineKey(i)] ?? 'RESELLABLE', serials);
      allocated.forEach((a) => a.serialNumbers?.forEach((s) => given.add(s)));
      return allocated;
    });
  };

  const picked =
    mode === 'WHOLE'
      ? wholeOrder()
      : lines.flatMap((l) => allocate(l.productId, Number(l.qty) || 0, l.condition, l.serials));
  const buildItems = () => picked.map(({ lineId, ...item }) => item);

  /** What these lines give back: the return that completes an item takes what rounding left over. */
  const valueOf = (items: any[]) =>
    round2(
      [...new Set(items.map(lineKey))].reduce((total, key) => {
        const mine = items.filter((i) => lineKey(i) === key);
        const asked = mine.reduce((s, i) => s + i.quantity * i.unitPrice, 0);
        const returned = mine.reduce((s, i) => s + i.quantity, 0);
        const lineSum = so.items
          .filter((i: any) => !i.parentItemId && lineKey(i) === key)
          .reduce((s: number, i: any) => s + Number(i.lineTotal), 0);
        const left = Math.max(0, round2(round2(lineSum * share) - (refundedValue[key] ?? 0)));
        const last = returned === refundableQty(key) && left - asked <= 0.01 * (returned + 1);
        return total + (last ? left : Math.min(left, round2(asked)));
      }, 0),
    );

  const refundTotal = valueOf(buildItems());

  // The effect above runs before the lines are worked out, so it is told the total here.
  if (previewTotal !== refundTotal) setPreviewTotal(refundTotal);
  const creditBack = money ? Math.min(money.handBack, Number(form.creditAmount) || 0) : 0;
  const splitInvalid = form.method === 'SPLIT' && !(Number(form.creditAmount) > 0 && Number(form.creditAmount) < refundTotal);

  const submit = async () => {
    setBusy(true);
    try {
      // The same id goes again if the reply was lost, so the refund is recorded once.
      const { data } = await sendOnce(`refund:${so.id}`, (requestId) =>
        api.post('/refunds/from-order', {
          requestId,
          salesOrderId: so.id,
          reason: form.reason,
          method: form.method,
          creditAmount: form.method === 'SPLIT' ? Number(form.creditAmount) || 0 : undefined,
          notes: form.notes || undefined,
          items: buildItems(),
        }),
      );
      toast.success(t(data?.status === 'PENDING' ? 'refunds.sentForApproval' : 'common.saved'));
      router.push('/refunds');
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-2xl font-bold">{t('refunds.newRefund')} — {so.number}</h1>
        <StatusChip status={so.status} />
        <div className="ms-auto flex gap-2">
          <Button variant={mode === 'ITEMS' ? 'default' : 'outline'} onClick={() => setMode('ITEMS')}>
            <ListPlus /> {t('refunds.specificItems')}
          </Button>
          <Button variant={mode === 'WHOLE' ? 'default' : 'outline'} onClick={() => setMode('WHOLE')}>
            <CheckSquare /> {t('refunds.wholeOrder')}
          </Button>
        </div>
      </div>

      {/* Order quantities at a glance — remaining drops live as refund lines are added */}
      <Card>
        <CardHeader><CardTitle>{t('refunds.orderQuantities')}</CardTitle></CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('common.product')}</TableHead>
                <TableHead className="w-24 text-end">{t('common.quantity')}</TableHead>
                <TableHead className="w-32 text-end">{t('refunds.alreadyRefunded')}</TableHead>
                <TableHead className="w-28 text-end">{t('refunds.thisRefund')}</TableHead>
                <TableHead className="w-28 text-end">{t('orders.remaining')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {orderLines.map((i: any) => {
                const already = i.quantity - i.left;
                const current = picked.filter((p) => p.lineId === i.id).reduce((s, p) => s + p.quantity, 0);
                const remaining = Math.max(0, i.left - current);
                return (
                  <TableRow key={i.id}>
                    <TableCell>
                      <div className="font-medium">{lineName(i)}</div>
                      <div className="font-mono text-xs text-muted-foreground">{i.product?.sku}</div>
                    </TableCell>
                    <TableCell className="text-end tabular-nums">{i.quantity}</TableCell>
                    <TableCell className="text-end tabular-nums">
                      {already > 0 ? <span className="font-medium text-amber-600 dark:text-amber-400">{already}</span> : '—'}
                    </TableCell>
                    <TableCell className="text-end tabular-nums">
                      {current > 0 ? <span className="font-semibold text-destructive">−{current}</span> : '—'}
                    </TableCell>
                    <TableCell className={`text-end tabular-nums font-semibold ${remaining === 0 ? 'text-muted-foreground' : 'text-green-600 dark:text-green-400'}`}>
                      {remaining}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>{t('common.items')}</CardTitle></CardHeader>
        <CardContent>
          {mode === 'WHOLE' ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('common.product')}</TableHead>
                  <TableHead className="text-end">{t('refunds.refundQty')}</TableHead>
                  <TableHead className="text-end">{t('common.unitPrice')}</TableHead>
                  <TableHead className="w-36">{t('refunds.condition')}</TableHead>
                  <TableHead>{t('inventory.serials')}</TableHead>
                  <TableHead className="text-end">{t('common.lineTotal')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {orderLines.map((i: any) => {
                  const qty = i.left;
                  const serials = picked.find((p) => p.lineId === i.id)?.serialNumbers;
                  return (
                    <TableRow key={i.id} className={qty === 0 ? 'opacity-50' : ''}>
                      <TableCell>
                        <div className="font-medium">{lineName(i)}</div>
                        <div className="font-mono text-xs text-muted-foreground">{i.product?.sku}</div>
                      </TableCell>
                      <TableCell className="text-end tabular-nums">
                        {qty}
                        {qty < i.quantity && <span className="text-xs text-muted-foreground"> / {i.quantity}</span>}
                      </TableCell>
                      <TableCell className="text-end tabular-nums">{fmtMoney(paidPrice(i))}</TableCell>
                      <TableCell>
                        <Select value={wholeCond[lineKey(i)] ?? 'RESELLABLE'} onChange={(e) => setWholeCond({ ...wholeCond, [lineKey(i)]: e.target.value })}>
                          <option value="RESELLABLE">{t('refunds.RESELLABLE')}</option>
                          <option value="DAMAGED">{t('refunds.DAMAGED')}</option>
                        </Select>
                      </TableCell>
                      <TableCell className="whitespace-normal font-mono text-xs" dir="ltr">
                        {serials?.join(', ') || '—'}
                      </TableCell>
                      <TableCell className="text-end tabular-nums font-medium">{fmtMoney(valueOf(picked.filter((p) => p.lineId === i.id).map(({ lineId, ...item }) => item)))}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          ) : (
            <div className="space-y-3">
              {lines.length === 0 && (
                <p className="text-sm text-muted-foreground">{t('refunds.addLineHint')}</p>
              )}
              <Table>
                {lines.length > 0 && (
                  <TableHeader>
                    <TableRow>
                      <TableHead className="min-w-48">{t('common.product')}</TableHead>
                      <TableHead className="w-32 min-w-28">{t('refunds.refundQty')}</TableHead>
                      <TableHead className="w-36">{t('refunds.condition')}</TableHead>
                      <TableHead className="min-w-48">{t('inventory.serials')}</TableHead>
                      <TableHead className="w-28 text-end">{t('common.lineTotal')}</TableHead>
                      <TableHead className="w-10" />
                    </TableRow>
                  </TableHeader>
                )}
                <TableBody>
                  {lines.map((l, idx) => {
                    const item = itemByProduct(l.productId);
                    const maxQty = refundableQty(l.productId);
                    // Serials are asked for only where some went out, and fix the quantity only where every piece has one.
                    const soldCount = soldSerials[l.productId]?.length ?? 0;
                    const tracked = !!item?.product?.trackSerials && soldCount > 0;
                    const fromSerials = tracked && soldCount >= maxQty;
                    return (
                      <TableRow key={idx}>
                        <TableCell>
                          <Select
                            value={l.productId}
                            onChange={(e) => setLine(idx, { productId: e.target.value, qty: soldSerials[e.target.value]?.length ? 0 : 1, serials: [] })}
                          >
                            {products
                              .filter((i: any) => lineKey(i) === l.productId || (!usedProducts.includes(lineKey(i)) && refundableQty(lineKey(i)) > 0))
                              .map((i: any) => (
                                <option key={lineKey(i)} value={lineKey(i)}>
                                  {lineName(i)}{i.product?.sku ? ` (${i.product.sku})` : ''}
                                </option>
                              ))}
                          </Select>
                        </TableCell>
                        <TableCell className="min-w-28">
                          <Input
                            type="number"
                            min={0}
                            max={maxQty}
                            disabled={fromSerials}
                            className="tabular-nums"
                            placeholder="1"
                            value={l.qty}
                            onChange={(e) => setLine(idx, {
                              qty: e.target.value === '' ? '' : Math.min(maxQty, Math.max(0, Number(e.target.value))),
                              // A bundle's serials were picked for the old quantity.
                              ...(item?.isComposite ? { serials: [] } : {}),
                            })}
                          />
                        </TableCell>
                        <TableCell>
                          <Select value={l.condition} onChange={(e) => setLine(idx, { condition: e.target.value })}>
                            <option value="RESELLABLE">{t('refunds.RESELLABLE')}</option>
                            <option value="DAMAGED">{t('refunds.DAMAGED')}</option>
                          </Select>
                        </TableCell>
                        <TableCell className="whitespace-normal">
                          {tracked ? (
                            // Pick the exact sold serials to take back — quantity follows the selection
                            <SerialPicker
                              productId={l.productId}
                              max={maxQty}
                              params={{ status: 'SOLD', salesOrderId: so.id }}
                              value={l.serials}
                              onChange={(serials) => setLine(idx, { serials, qty: fromSerials ? serials.length : Math.max(serials.length, Number(l.qty) || 0) })}
                              placeholder={t('refunds.pickSoldSerials')}
                            />
                          ) : serialParts(item ?? {}).length ? (
                            <div className="space-y-2">
                              {serialParts(item).map((part) => {
                                const sold = soldSerials[part.productId] ?? [];
                                return (
                                  <div key={part.id}>
                                    <div className="text-xs text-muted-foreground">{part.product.name}</div>
                                    <SerialPicker
                                      productId={part.productId}
                                      max={Number(part.quantity) * (Number(l.qty) || 0)}
                                      params={{ status: 'SOLD', salesOrderId: so.id }}
                                      value={l.serials.filter((s) => sold.includes(s))}
                                      onChange={(serials) => setLine(idx, { serials: [...l.serials.filter((s) => !sold.includes(s)), ...serials] })}
                                      placeholder={t('refunds.pickSoldSerials')}
                                    />
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="text-end tabular-nums font-medium">
                          {fmtMoney(valueOf(allocate(l.productId, Number(l.qty) || 0, l.condition, [])))}
                        </TableCell>
                        <TableCell>
                          <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-destructive" onClick={() => setLines(lines.filter((_, j) => j !== idx))}>
                            <Trash2 />
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              <Button variant="outline" size="sm" onClick={addLine} disabled={availableProducts.length === 0}>
                <Plus /> {t('refunds.addLine')}
              </Button>
            </div>
          )}

          <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={t('refunds.reason')}>
              <Select value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })}>
                {['DEFECTIVE', 'WRONG_ITEM', 'CHANGE_OF_MIND', 'OTHER'].map((x) => (
                  <option key={x} value={x}>{t(`refunds.${x}`)}</option>
                ))}
              </Select>
            </Field>
            <Field label={t('common.method')}>
              <Select value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value })}>
                {['CASH', 'STORE_CREDIT', 'SPLIT', 'EXCHANGE'].map((x) => (
                  <option key={x} value={x}>{t(`refunds.${x}`)}</option>
                ))}
              </Select>
            </Field>
            {form.method === 'SPLIT' && (
              <Field label={t('refunds.creditPart')}>
                <FormattedNumberInput placeholder="0.00" value={form.creditAmount ?? ''} onChange={(e) => setForm({ ...form, creditAmount: e.target.value })} />
              </Field>
            )}
            {money && form.method !== 'EXCHANGE' && (
              <div className="rounded-md bg-muted p-3 text-sm sm:col-span-2">
                <div className="flex flex-wrap gap-x-6 gap-y-1">
                  <span>{t('refunds.clearsDebt')}: <b className="tabular-nums">{fmtMoney(refundTotal - money.handBack)}</b></span>
                  {form.method === 'STORE_CREDIT' ? (
                    <span>{t('refunds.toCredit')}: <b className="tabular-nums">{fmtMoney(money.handBack)}</b></span>
                  ) : (
                    <>
                      <span>{t('refunds.cashBack')}: <b className="tabular-nums">{fmtMoney(money.handBack - creditBack)}</b></span>
                      {form.method === 'SPLIT' && <span>{t('refunds.toCredit')}: <b className="tabular-nums">{fmtMoney(creditBack)}</b></span>}
                    </>
                  )}
                </div>
              </div>
            )}
            <Field label={t('common.notes')} className="sm:col-span-2">
              <Textarea rows={3} value={form.notes ?? ''} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder={t('refunds.notesPlaceholder')} />
            </Field>
          </div>

          <div className="mt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t pt-4">
            <div className="text-sm font-semibold">
              {t('refunds.refundTotal')}: <span className="tabular-nums">{fmtMoney(refundTotal)}</span>
            </div>
            <div className="flex flex-wrap gap-2 w-full sm:w-auto justify-end">
              <Button variant="outline" onClick={() => router.back()}>{t('common.cancel')}</Button>
              <Button disabled={busy || refundTotal <= 0 || splitInvalid} onClick={submit}>
                <Undo2 /> {t('refunds.newRefund')}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
