'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CalendarDays, X } from 'lucide-react';
import { cn } from '../lib/utils';
import AnchoredPanel from './ui/anchored-panel';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { todayIso } from '../lib/business-day';

/**
 * The date filter every history screen shares.
 *
 * One component rather than a picker per page, because "which dates am I
 * looking at" has to mean the same thing on the sales list, the purchase
 * list, a client's profile and a supplier's — the same presets, the same
 * inclusive end date, the same `from`/`to` on the wire. Pages that grew their
 * own would drift, and a range that quietly means something different on each
 * screen is worse than no filter at all.
 *
 * Both ends are inclusive and both are optional: a single day is `from` and
 * `to` on the same date, "everything since" leaves `to` empty, and clearing
 * both is the whole history. The server widens `to` to the end of its day, so
 * picking today never hides what happened this morning.
 */

export interface DateRangeValue {
  from: string;
  to: string;
}

export const EMPTY_RANGE: DateRangeValue = { from: '', to: '' };

/** Query parameters for a range, or nothing at all when it is empty. */
export function rangeParams(range: DateRangeValue): { from?: string; to?: string } {
  return {
    ...(range.from ? { from: range.from } : {}),
    ...(range.to ? { to: range.to } : {}),
  };
}

export const isRangeSet = (range: DateRangeValue) => Boolean(range.from || range.to);

function iso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

type PresetKey = 'today' | 'last7' | 'last30' | 'thisMonth' | 'lastMonth' | 'thisYear';

/** Counted from the store's today, which is the day the server will filter by. */
function presetRange(key: PresetKey): DateRangeValue {
  const today = todayIso();
  // The store's today, as plain calendar numbers to count back from.
  const now = new Date(`${today}T00:00:00`);
  const y = now.getFullYear();
  const m = now.getMonth();

  switch (key) {
    case 'today':
      return { from: today, to: today };
    case 'last7':
      return { from: iso(new Date(y, m, now.getDate() - 6)), to: today };
    case 'last30':
      return { from: iso(new Date(y, m, now.getDate() - 29)), to: today };
    case 'thisMonth':
      return { from: iso(new Date(y, m, 1)), to: today };
    case 'lastMonth':
      return { from: iso(new Date(y, m - 1, 1)), to: iso(new Date(y, m, 0)) };
    case 'thisYear':
      return { from: iso(new Date(y, 0, 1)), to: today };
  }
}

const PRESETS: { key: PresetKey; labelKey: string }[] = [
  { key: 'today', labelKey: 'dateRange.today' },
  { key: 'last7', labelKey: 'dateRange.last7' },
  { key: 'last30', labelKey: 'dateRange.last30' },
  { key: 'thisMonth', labelKey: 'dateRange.thisMonth' },
  { key: 'lastMonth', labelKey: 'dateRange.lastMonth' },
  { key: 'thisYear', labelKey: 'dateRange.thisYear' },
];

/** Short human label for the button: "12 Mar 2026", "1 Mar – 31 Mar 2026". */
export function formatRange(range: DateRangeValue, allLabel: string): string {
  if (!isRangeSet(range)) return allLabel;
  const fmt = (v: string) =>
    // The app's language, not the browser's.
    new Date(`${v}T00:00:00`).toLocaleDateString(typeof document !== 'undefined' && document.documentElement.lang === 'ar' ? 'ar-LB' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  if (range.from && range.to) return range.from === range.to ? fmt(range.from) : `${fmt(range.from)} – ${fmt(range.to)}`;
  return range.from ? `≥ ${fmt(range.from)}` : `≤ ${fmt(range.to)}`;
}

interface Props {
  value: DateRangeValue;
  onChange: (value: DateRangeValue) => void;
  className?: string;
  /** Shown on the button when no range is set. Defaults to "All time". */
  allLabel?: string;
}

export default function DateRangeFilter({ value, onChange, className, allLabel }: Props) {
  const t = useTranslations();
  const anchorRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  /*
   * The panel edits a copy. Applying on each keystroke would refetch the list
   * three times while someone types "2026-03-01", and a half-typed year is a
   * range that matches nothing — the table would blank out under them.
   */
  const [draft, setDraft] = useState<DateRangeValue>(value);
  const applied = useRef(value);

  useEffect(() => {
    // Keep the draft in step when the page resets the filter from outside.
    if (applied.current.from !== value.from || applied.current.to !== value.to) {
      applied.current = value;
      setDraft(value);
    }
  }, [value]);

  const apply = (next: DateRangeValue) => {
    applied.current = next;
    setDraft(next);
    setOpen(false);
    onChange(next);
  };

  const label = allLabel ?? t('dateRange.allTime');
  const active = isRangeSet(value);

  return (
    <div ref={anchorRef} className={cn('relative flex items-center gap-1', className)}>
      <Button
        type="button"
        variant="outline"
        className={cn('gap-2 font-normal', active && 'border-primary/40 bg-primary/5 font-medium text-foreground')}
        onClick={() => {
          setDraft(value);
          setOpen((o) => !o);
        }}
      >
        <CalendarDays className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="truncate">{formatRange(value, label)}</span>
      </Button>

      {/* A one-click way back to the whole history, without opening the panel
          to hunt for the Clear button inside it. */}
      {active && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-9 w-9 shrink-0 text-muted-foreground"
          title={t('common.clear')}
          aria-label={t('common.clear')}
          onClick={() => apply(EMPTY_RANGE)}
        >
          <X className="h-4 w-4" />
        </Button>
      )}

      <AnchoredPanel anchorRef={anchorRef} open={open} onClose={() => setOpen(false)} className="w-72">
        <div className="space-y-3 p-2">
          <div className="grid grid-cols-2 gap-1.5">
            {PRESETS.map((p) => {
              const preset = presetRange(p.key);
              const selected = value.from === preset.from && value.to === preset.to;
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => apply(preset)}
                  className={cn(
                    'rounded-md border px-2 py-1.5 text-xs font-medium transition-colors',
                    selected
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-transparent bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  {t(p.labelKey)}
                </button>
              );
            })}
          </div>

          <div className="space-y-2 border-t pt-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">{t('common.from')}</Label>
                <Input
                  type="date"
                  value={draft.from}
                  max={draft.to || undefined}
                  onChange={(e) => setDraft({ ...draft, from: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">{t('common.to')}</Label>
                <Input
                  type="date"
                  value={draft.to}
                  min={draft.from || undefined}
                  onChange={(e) => setDraft({ ...draft, to: e.target.value })}
                />
              </div>
            </div>
            <div className="flex justify-between gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => apply(EMPTY_RANGE)}>
                {t('common.clear')}
              </Button>
              <Button type="button" size="sm" onClick={() => apply(draft)}>
                {t('common.confirm')}
              </Button>
            </div>
          </div>
        </div>
      </AnchoredPanel>
    </div>
  );
}
