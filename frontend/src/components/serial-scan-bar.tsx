'use client';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { AlertTriangle, CheckCircle2, ScanLine } from 'lucide-react';
import { api, errMsg } from '../lib/api';
import { beep } from '../lib/scan-feedback';
import { extractSerial } from '../lib/serial';
import { cn } from '../lib/utils';
import { Input } from './ui/input';

export interface ScanBarItem {
  productId: string;
  /** How many serials this line still takes. */
  quantity: number;
  name: string;
}

/**
 * Add serials to an order by scanning them.
 *
 * One field serves every line in the dialog: the scanned serial says which
 * product it belongs to, so the operator never has to find the right line
 * first. USB scanners type the serial and press Enter, which is all this
 * needs; keystrokes that land elsewhere in the dialog are caught too.
 */
export default function SerialScanBar({
  items,
  value,
  onChange,
}: {
  items: ScanBarItem[];
  value: Record<string, string[]>;
  onChange: (next: Record<string, string[]>) => void;
}) {
  const t = useTranslations();
  const [text, setText] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // A scan resolves asynchronously, so it must read the latest selection.
  const valueRef = useRef(value);
  valueRef.current = value;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const inFlight = useRef<Set<string>>(new Set());

  const fail = (message: string) => {
    setFeedback({ ok: false, text: message });
    beep(false);
  };

  const handle = async (raw: string) => {
    const serial = extractSerial(raw);
    if (!serial) return;
    const key = serial.toUpperCase();
    if (inFlight.current.has(key)) return;

    const already = Object.values(valueRef.current).some((list) =>
      list.some((s) => s.toUpperCase() === key),
    );
    if (already) {
      setFeedback({ ok: false, text: t('scanOrder.duplicate') + ' — ' + serial });
      return;
    }

    inFlight.current.add(key);
    try {
      const { data } = await api.get(`/inventory/units/serial/${encodeURIComponent(serial)}`);
      if (data.status !== 'IN_STOCK') {
        return fail(t('scanOrder.notSellable', { serial, status: t(`status.${data.status}`) }));
      }
      const item = itemsRef.current.find((i) => i.productId === data.product.id);
      if (!item) {
        return fail(t('scanOrder.notOnOrder', { serial, product: data.product.name }));
      }
      const current = valueRef.current[item.productId] ?? [];
      if (current.length >= item.quantity) {
        return fail(t('scanOrder.lineFull', { product: item.name, count: item.quantity }));
      }
      // Written back at once, so a second reply before the next render adds to it.
      valueRef.current = { ...valueRef.current, [item.productId]: [...current, data.serialNumber] };
      onChangeRef.current(valueRef.current);
      setFeedback({ ok: true, text: t('scanOrder.addedTo', { serial: data.serialNumber, product: item.name }) });
      beep(true);
    } catch (e: any) {
      fail(e?.response?.status === 404 ? t('scanOrder.unknownSerial', { serial }) : errMsg(e));
    } finally {
      inFlight.current.delete(key);
    }
  };
  const handleRef = useRef(handle);
  handleRef.current = handle;

  useEffect(() => {
    inputRef.current?.focus();
    let buffer = '';
    let last = 0;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const now = Date.now();
      if (now - last > 100) buffer = ''; // scanners type far faster than a person
      last = now;
      if (e.key === 'Enter') {
        const code = buffer.trim();
        buffer = '';
        if (code.length >= 3) {
          e.preventDefault();
          void handleRef.current(code);
          inputRef.current?.focus();
        }
      } else if (e.key.length === 1) {
        buffer += e.key;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="space-y-1.5">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const v = text;
          setText('');
          void handle(v);
          inputRef.current?.focus();
        }}
      >
        <div className="relative">
          <ScanLine className="absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-emerald-600" />
          <Input
            ref={inputRef}
            dir="ltr"
            className="h-11 border-emerald-500/50 ps-9 font-mono"
            placeholder={t('scanOrder.scanBarPlaceholder')}
            value={text}
            autoCapitalize="characters"
            autoComplete="off"
            onChange={(e) => setText(e.target.value)}
          />
        </div>
      </form>
      {feedback && (
        <p
          className={cn(
            'flex items-start gap-1.5 rounded-md px-3 py-2 text-sm font-medium',
            feedback.ok
              ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
              : 'bg-destructive/10 text-destructive',
          )}
          aria-live="polite"
        >
          {feedback.ok ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span dir="auto">{feedback.text}</span>
        </p>
      )}
    </div>
  );
}
