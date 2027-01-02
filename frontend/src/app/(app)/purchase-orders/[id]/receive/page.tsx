'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronRight,
  Keyboard,
  Loader2,
  Minus,
  PackageCheck,
  Plus,
  ScanLine,
  Trash2,
} from 'lucide-react';
import { api, errMsg } from '../../../../../lib/api';
import { invalidateCache } from '../../../../../lib/cache';
import { sendOnce } from '../../../../../lib/pay-once';
import { extractSerial } from '../../../../../lib/serial';
import { beep } from '../../../../../lib/scan-feedback';
import { useScanner } from '../../../../../lib/use-scanner';
import { cn } from '../../../../../lib/utils';
import { Button } from '../../../../../components/ui/button';
import { Input } from '../../../../../components/ui/input';
import { Skeleton } from '../../../../../components/ui/skeleton';
import LoadError from '../../../../../components/load-error';

/** The backend rejects anything longer; catch it at the scanner instead of on submit. */
const MAX_SERIAL_LEN = 18;

type Line = {
  productId: string;
  name: string;
  sku: string;
  trackSerials: boolean;
  ordered: number;
  received: number;
  /** Ordered minus already received — the most this session may add. */
  outstanding: number;
  /** Captured this session. Serial-tracked products only. */
  serials: string[];
  /** Plain count for products that carry no serials (bulk goods, services). */
  qty: number;
};

/** A line contributes this many units to the receipt. */
const unitsOf = (l: Line) => (l.trackSerials ? l.serials.length : l.qty);

/* -------------------------------------------------------------------------- */

/** Progress pill: captured over outstanding, coloured once the line is complete. */
function Counter({ done, total, className }: { done: number; total: number; className?: string }) {
  const complete = done >= total && total > 0;
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-sm font-semibold tabular-nums',
        complete ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : 'bg-muted text-muted-foreground',
        className,
      )}
    >
      {complete && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
      {done}/{total}
    </span>
  );
}

function ProgressBar({ done, total }: { done: number; total: number }) {
  const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className={cn('h-full rounded-full transition-all', done >= total ? 'bg-emerald-500' : 'bg-primary')}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */

/**
 * Scan-to-receive.
 *
 * Built for one hand in a warehouse doorway, so the whole screen does one job
 * at a time: pick a product, then fill it. Received quantity is defined as the
 * number of serials captured — scan five and you receive five, scan three and
 * three arrive with two still outstanding. That makes serials impossible to
 * skip on a tracked product without ever blocking a short delivery.
 *
 * Driven by a USB/Bluetooth barcode scanner: it types the serial and presses
 * Enter, and every serial is checked (length, duplicates, already registered)
 * before it counts.
 */
export default function ReceivePurchaseOrderPage() {
  const t = useTranslations();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const poId = params.id;

  const [po, setPo] = useState<any>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  /* --- scanner state --- */
  const [manual, setManual] = useState('');
  const [checking, setChecking] = useState(false);
  /** Lookups still waiting on the server. */
  const lookupsRef = useRef(0);
  /** `lines` including units added since the last render. */
  const linesRef = useRef(lines);
  linesRef.current = lines;
  /** Why the last serial was refused. Shown beside the input, not as a toast. */
  const [scanError, setScanError] = useState<string | null>(null);
  /** The last serial accepted, echoed big so it can be read at a glance. */
  const [lastAdded, setLastAdded] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const active = lines.find((l) => l.productId === activeId) ?? null;
  /**
   * The live addSerial, so the page-wide scanner listener always runs the
   * current duplicate gate rather than the one from its first render.
   */
  const addSerialRef = useRef<(raw: string) => Promise<void>>(async () => {});
  /** Serials mid-flight, so a repeated decode cannot double-add one. */
  const inFlightRef = useRef<Set<string>>(new Set());
  const activeRef = useRef<Line | null>(active);
  activeRef.current = active;

  useEffect(() => {
    let cancelled = false;
    api
      .get(`/purchase-orders/${poId}`)
      .then(({ data }) => {
        if (cancelled) return;
        setPo(data);
        setLines(
          (data.items ?? [])
            .map((i: any) => ({
              productId: i.productId,
              name: i.product?.name ?? '—',
              sku: i.product?.sku ?? '',
              trackSerials: Boolean(i.product?.trackSerials) && !i.product?.isService,
              ordered: i.quantity,
              received: i.receivedQty,
              outstanding: Math.max(0, i.quantity - i.receivedQty),
              serials: [],
              qty: 0,
            }))
            .filter((l: Line) => l.outstanding > 0),
        );
      })
      .catch(setLoadError);
    return () => {
      cancelled = true;
    };
  }, [poId]);

  const totalUnits = lines.reduce((s, l) => s + unitsOf(l), 0);

  // Scans live only on this screen until they are sent.
  useEffect(() => {
    if (!totalUnits) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [totalUnits]);
  const totalOutstanding = lines.reduce((s, l) => s + l.outstanding, 0);

  /** Every serial captured in this session, across all products. */
  const allSerials = useMemo(() => {
    const m = new Map<string, string>();
    for (const l of lines) for (const s of l.serials) m.set(s.toUpperCase(), l.name);
    return m;
  }, [lines]);

  /* ------------------------------ capture --------------------------------- */

  const buzz = (ms: number | number[]) => {
    try {
      navigator.vibrate?.(ms);
    } catch {
      /* unsupported */
    }
  };

  /**
   * Refuse a serial and clear the field for the next one.
   *
   * Clearing matters as much as the message: leaving a rejected value sitting
   * in the box means the next scan lands behind it, and someone working through
   * a pallet has to stop and empty the field by hand every time a label is a
   * duplicate. The buzz pattern is deliberately unlike the single pulse a
   * successful add gives, so a bad read is felt without looking at the screen.
   */
  const reject = (message: string) => {
    // Inline rather than a toast: the toaster sits bottom-right, which on a
    // phone lands squarely on top of the fixed footer button — and a scanning
    // error belongs beside the input the operator is already looking at.
    setScanError(message);
    setLastAdded(null);
    beep(false);
    buzz([40, 60, 40]);
  };

  /**
   * Commit one serial to the active product.
   *
   * Three gates, cheapest first: the length the backend enforces, this
   * session's own captures, then the database. The last one costs a round trip,
   * so it runs only after the local checks pass, and the first two are checked
   * again once it answers: other scans may have been added in the meantime.
   */
  const addSerial = async (raw: string) => {
    const line = activeRef.current;
    if (!line) return;
    // Every path lands here — camera, typing, paste — so the label record is
    // unwrapped once, in one place, rather than at each call site.
    const serial = extractSerial(raw);
    if (!serial) return;
    // Cleared now, not when the server answers, so the next scan has an empty field.
    setManual('');

    if (serial.length > MAX_SERIAL_LEN) {
      reject(t('receive.serialTooLong', { max: MAX_SERIAL_LEN }));
      return;
    }
    if (line.serials.length >= line.outstanding) {
      reject(t('receive.lineFull', { count: line.outstanding }));
      return;
    }
    const key = serial.toUpperCase();
    const clash = allSerials.get(key);
    if (clash) {
      // Scanning a unit's barcode and then its QR lands here.
      reject(t('receive.duplicateInBatch', { product: clash }));
      return;
    }
    /*
     * Claim the serial before the first await. The gate above only sees what
     * has already reached state, so a second read of the same label clears it
     * while the first is still waiting on the lookup and the unit gets counted
     * twice. This ref is read and written with nothing
     * suspended in between, so only the first caller proceeds.
     */
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);

    lookupsRef.current += 1;
    setChecking(true);
    try {
      await api.get(`/inventory/units/serial/${encodeURIComponent(serial)}`);
      // A hit means the serial is already registered to a unit in stock.
      reject(t('receive.alreadyRegistered'));
      return;
    } catch (e: any) {
      if (e?.response?.status !== 404) {
        reject(errMsg(e));
        return;
      }
      // 404 is the good case: nothing owns this serial yet.
    } finally {
      inFlightRef.current.delete(key);
      lookupsRef.current -= 1;
      setChecking(lookupsRef.current > 0);
    }

    const target = linesRef.current.find((l) => l.productId === line.productId);
    if (!target) return;
    if (target.serials.length >= target.outstanding) {
      reject(t('receive.lineFull', { count: target.outstanding }));
      return;
    }
    const taken = linesRef.current.find((l) => l.serials.some((s) => s.toUpperCase() === key));
    if (taken) {
      reject(t('receive.duplicateInBatch', { product: taken.name }));
      return;
    }
    linesRef.current = linesRef.current.map((l) =>
      l.productId === line.productId ? { ...l, serials: [...l.serials, serial] } : l,
    );
    setLines(linesRef.current);
    setScanError(null);
    setLastAdded(serial);
    beep(true);
    buzz(35);
  };

  addSerialRef.current = addSerial;
  useScanner((code) => void addSerialRef.current(code));

  const removeSerial = (productId: string, index: number) => {
    setLines((prev) =>
      prev.map((l) => (l.productId === productId ? { ...l, serials: l.serials.filter((_, i) => i !== index) } : l)),
    );
  };

  const setQty = (productId: string, next: number) => {
    setLines((prev) =>
      prev.map((l) => (l.productId === productId ? { ...l, qty: Math.max(0, Math.min(l.outstanding, next)) } : l)),
    );
  };

  const openProduct = (id: string) => {
    setActiveId(id);
    setScanError(null);
    setLastAdded(null);
    setManual('');
  };

  const closeProduct = () => {
    setActiveId(null);
    setManual('');
  };

  /* ------------------------------ submit ---------------------------------- */

  const submit = async () => {
    const payload = lines
      .filter((l) => unitsOf(l) > 0)
      .map((l) => ({
        productId: l.productId,
        quantity: unitsOf(l),
        ...(l.trackSerials ? { serialNumbers: l.serials } : {}),
      }));
    if (payload.length === 0) {
      toast.error(t('receive.nothingToReceive'));
      return;
    }
    setSubmitting(true);
    try {
      const { data } = await sendOnce(`receive:${poId}`, (requestId) =>
        api.post(`/purchase-orders/${poId}/receive`, { requestId, lines: payload }),
      );
      invalidateCache('purchase-orders');
      invalidateCache('inventory');
      if (data?.alreadyReceived) toast.info(t('receive.alreadyReceived'));
      else toast.success(t('receive.receivedUnits', { count: payload.reduce((s, l) => s + l.quantity, 0) }));
      router.push('/purchase-orders');
    } catch (e) {
      toast.error(errMsg(e));
      setSubmitting(false);
    }
  };

  /* ------------------------------ render ---------------------------------- */

  if (!po && loadError) return <LoadError error={loadError} />;

  if (!po) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (['RECEIVED', 'CLOSED', 'CANCELLED'].includes(po.status)) {
    return (
      <div className="space-y-4">
        <p className="rounded-md border p-4 text-sm">{t('receive.closedOrder', { status: t(`status.${po.status}`) })}</p>
        <Button variant="outline" onClick={() => router.push('/purchase-orders')}>
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t('common.back')}
        </Button>
      </div>
    );
  }

  /* ---------- Scanner: one product, full screen ---------- */
  if (active) {
    const done = active.serials.length;
    const remaining = active.outstanding - done;
    const tooLong = extractSerial(manual).length > MAX_SERIAL_LEN;

    return (
      <div className="fixed inset-0 z-50 flex flex-col bg-background">
        {/* Header */}
        <div className="flex items-center gap-3 border-b px-3 py-2.5">
          <Button variant="ghost" size="icon" className="h-10 w-10 shrink-0" onClick={closeProduct}>
            <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
          </Button>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold">{active.name}</div>
            <div className="truncate font-mono text-[11px] text-muted-foreground">{active.sku}</div>
          </div>
          <Counter done={done} total={active.outstanding} className="text-base" />
        </div>
        <ProgressBar done={done} total={active.outstanding} />

        {/* Ready panel: the scanner needs no viewfinder, only a clear sign that
            it is listening and what the last read did. */}
        <div
          className={cn(
            'flex shrink-0 flex-col items-center gap-1 border-b px-4 py-6 text-center transition-colors',
            scanError ? 'bg-destructive/10' : lastAdded ? 'bg-emerald-500/10' : 'bg-emerald-500/5',
          )}
          aria-live="polite"
        >
          {checking ? (
            <Loader2 className="h-10 w-10 animate-spin text-emerald-600" />
          ) : scanError ? (
            <AlertTriangle className="h-10 w-10 text-destructive" />
          ) : lastAdded ? (
            <Check className="h-10 w-10 text-emerald-600" strokeWidth={3} />
          ) : (
            <div className="relative">
              <ScanLine className="h-10 w-10 text-emerald-600" />
              <span className="absolute -end-1 -top-1 flex h-3 w-3">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
                <span className="relative inline-flex h-3 w-3 rounded-full bg-emerald-500" />
              </span>
            </div>
          )}
          <div className="text-lg font-semibold">
            {scanError ? t('receive.notAdded') : lastAdded ? t('receive.added') : t('receive.readyTitle')}
          </div>
          <div className="max-w-full truncate font-mono text-sm text-muted-foreground" dir="ltr">
            {scanError ? '' : (lastAdded ?? t('receive.readyHint'))}
          </div>
        </div>

        {/* Manual entry: the scanner types into this field too and sends Enter. */}
        <div className="shrink-0 border-b bg-muted/30 px-3 py-3">
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void addSerial(manual);
              inputRef.current?.focus();
            }}
          >
            <div className="relative min-w-0 flex-1">
              <Keyboard className="absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              {/* Deliberately no maxLength: it would silently clip an
                  over-long paste down to 18 characters and accept it, and a
                  truncated serial is a wrong serial in stock. Let the length
                  check reject it out loud instead. */}
              <Input
                ref={inputRef}
                autoFocus
                dir="ltr"
                className={cn('h-12 ps-9 font-mono text-base', tooLong && 'border-destructive focus-visible:ring-destructive')}
                placeholder={t('receive.typeSerial')}
                value={manual}
                autoCapitalize="characters"
                autoComplete="off"
                onChange={(e) => setManual(e.target.value)}
              />
            </div>
            <Button
              type="submit"
              size="lg"
              variant="outline"
              className="h-12 shrink-0 gap-1.5 px-5 text-base"
              disabled={!manual.trim() || tooLong}
            >
              <Plus className="h-5 w-5" />
              {t('common.add')}
            </Button>
          </form>

          {(tooLong || scanError) && (
            <p className="mt-2 flex items-start gap-1.5 rounded-md bg-destructive/10 px-2.5 py-2 text-xs font-medium text-destructive">
              <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
              <span>{tooLong ? t('receive.serialTooLong', { max: MAX_SERIAL_LEN }) : scanError}</span>
            </p>
          )}

        </div>

        {/* Captured list — newest first, so the last scan is under your thumb. */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {done === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
              <PackageCheck className="h-8 w-8 text-muted-foreground/40" />
              <p className="text-sm text-muted-foreground">
                {t('receive.noneYet', { count: active.outstanding })}
              </p>
            </div>
          ) : (
            <ul className="divide-y">
              {active.serials
                .map((s, i) => ({ s, i }))
                .reverse()
                .map(({ s, i }) => (
                  <li key={`${s}-${i}`} className="flex items-center gap-3 px-3 py-2.5">
                    <span className="w-6 shrink-0 text-xs tabular-nums text-muted-foreground">{i + 1}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-sm" dir="ltr">
                      {s}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9 shrink-0 text-muted-foreground hover:text-destructive"
                      onClick={() => removeSerial(active.productId, i)}
                      title={t('common.remove')}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </li>
                ))}
            </ul>
          )}
        </div>

        {/* Thumb-reachable close-out */}
        <div className="shrink-0 border-t bg-background p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <Button size="lg" className="h-14 w-full text-base" onClick={closeProduct}>
            {remaining > 0 ? t('receive.doneWithRemaining', { count: remaining }) : t('receive.doneProduct')}
          </Button>
        </div>
      </div>
    );
  }

  /* ---------- Product list ---------- */
  return (
    <div className="pb-28">
      <div className="mb-4 flex items-start gap-3">
        <Button variant="ghost" size="icon" className="h-10 w-10 shrink-0" aria-label={t('common.back')} onClick={() => (!totalUnits || window.confirm(t('receive.leaveConfirm'))) && router.push('/purchase-orders')}>
          <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
        </Button>
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{t('orders.receive')}</h1>
          <p className="truncate text-sm text-muted-foreground">
            <span className="font-mono">{po.number}</span> · {po.supplier?.name}
          </p>
        </div>
      </div>

      {lines.length === 0 ? (
        <div className="rounded-lg border p-10 text-center">
          <PackageCheck className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
          <p className="text-sm text-muted-foreground">{t('receive.allReceived')}</p>
        </div>
      ) : (
        <ul className="space-y-2.5">
          {lines.map((l) => {
            const done = unitsOf(l);
            const complete = done >= l.outstanding;
            return (
              <li key={l.productId} className="rounded-lg border bg-card">
                {l.trackSerials ? (
                  <button
                    type="button"
                    onClick={() => openProduct(l.productId)}
                    className="flex w-full items-center gap-3 p-3.5 text-start transition-colors hover:bg-muted/40"
                  >
                    <span
                      className={cn(
                        'flex h-11 w-11 shrink-0 items-center justify-center rounded-lg',
                        complete ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : 'bg-primary/10 text-primary',
                      )}
                    >
                      {complete ? <Check className="h-5 w-5" strokeWidth={3} /> : <ScanLine className="h-5 w-5" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{l.name}</span>
                      <span className="block truncate font-mono text-[11px] text-muted-foreground">{l.sku}</span>
                      <span className="mt-2 block">
                        <ProgressBar done={done} total={l.outstanding} />
                      </span>
                    </span>
                    <Counter done={done} total={l.outstanding} />
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground rtl:rotate-180" />
                  </button>
                ) : (
                  /* No serials on this product — a plain count is the honest control. */
                  <div className="flex items-center gap-3 p-3.5">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{l.name}</span>
                      <span className="block truncate font-mono text-[11px] text-muted-foreground">
                        {l.sku} · {t('receive.noSerials')}
                      </span>
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-10 w-10"
                        disabled={l.qty <= 0}
                        onClick={() => setQty(l.productId, l.qty - 1)}
                      >
                        <Minus className="h-4 w-4" />
                      </Button>
                      {/* Type or paste the whole quantity; clamped to what is still outstanding. */}
                      <Input
                        type="number"
                        inputMode="numeric"
                        min={0}
                        max={l.outstanding}
                        step={1}
                        value={l.qty === 0 ? '' : l.qty}
                        placeholder="0"
                        aria-label={l.name}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => setQty(l.productId, Math.floor(Number(e.target.value) || 0))}
                        className="h-10 w-20 text-center text-base font-semibold tabular-nums"
                      />
                      <span className="w-10 text-xs text-muted-foreground tabular-nums">/{l.outstanding}</span>
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-10 w-10"
                        disabled={l.qty >= l.outstanding}
                        onClick={() => setQty(l.productId, l.qty + 1)}
                      >
                        <Plus className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-10"
                        disabled={l.qty >= l.outstanding}
                        onClick={() => setQty(l.productId, l.outstanding)}
                      >
                        {t('receive.receiveRemaining')}
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* Sticky close-out: the running total is the thing you check before committing. */}
      {lines.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur md:start-64">
          <div className="mx-auto flex max-w-3xl items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                {t('receive.toReceive')}
              </div>
              <div className="text-lg font-semibold tabular-nums">
                {totalUnits}
                <span className="text-sm font-normal text-muted-foreground">/{totalOutstanding}</span>
              </div>
            </div>
            <Button
              size="lg"
              className="h-14 shrink-0 gap-2 px-6 text-base"
              disabled={totalUnits === 0 || submitting}
              onClick={submit}
            >
              {submitting ? <Loader2 className="h-5 w-5 animate-spin" /> : <PackageCheck className="h-5 w-5" />}
              {t('orders.receive')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
