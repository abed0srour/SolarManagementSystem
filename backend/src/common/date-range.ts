/**
 * Turning a `?from=&to=` pair into a Prisma date filter.
 *
 * Every history screen in the app now takes the same two query parameters —
 * the dashboard, the sales and purchase lists, a client's or supplier's
 * profile — so the parsing lives in one place rather than being re-derived,
 * slightly differently, in each service. Slightly differently is the real
 * risk: a `to` that is not widened to the end of its day silently excludes
 * everything that happened after midnight on the last day of the range, which
 * reads as "yesterday's sales are missing" rather than as a bug in a filter.
 *
 * Both ends are optional and independent. `from` alone is "since", `to` alone
 * is "up to and including", neither is "all of it" — which is what an absent
 * filter has to mean, or every list would quietly start hiding its own
 * history the moment this was wired in.
 */

import { businessDay, endOfBusinessDay, startOfBusinessDay } from './business-day';

export interface DateRange {
  gte?: Date;
  lte?: Date;
}

/** Start of the given day, or undefined when the input is not a date. */
function startOfDay(value?: string): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  // A bare `YYYY-MM-DD` is the store's day; a full timestamp is taken as
  // given, so "from 14:00" means from 14:00.
  return /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? startOfBusinessDay(value.trim()) : d;
}

/** End of the given day, inclusive. */
function endOfDay(value?: string): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? endOfBusinessDay(value.trim()) : d;
}

/**
 * The filter itself, or `undefined` when neither end was given — so it can be
 * spread into a `where` without adding an empty object that Prisma would
 * treat as "this field must exist".
 */
export function dateRange(from?: string, to?: string): DateRange | undefined {
  // A range entered backwards is the operator's slip, not a reason to return
  // nothing at all; reading it the way they plainly meant is kinder than an
  // empty table with no explanation. Swapped before the ends are widened,
  // never after — widening is asymmetric, so swapping two already-widened
  // bounds produces a range that starts at the end of one day and stops at
  // the start of an earlier one, which matches nothing at all.
  const a = startOfDay(from);
  const b = startOfDay(to);
  const [rawFrom, rawTo] = a && b && a > b ? [to, from] : [from, to];

  const gte = startOfDay(rawFrom);
  const lte = endOfDay(rawTo);
  if (!gte && !lte) return undefined;
  return { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) };
}

/**
 * The same filter as a `where` fragment on a named column.
 *
 * `{ ...dateWhere('orderDate', from, to) }` adds the constraint when there is
 * one and nothing at all when there is not.
 */
export function dateWhere<K extends string>(
  field: K,
  from?: string,
  to?: string,
): Partial<Record<K, DateRange>> {
  const range = dateRange(from, to);
  return (range ? { [field]: range } : {}) as Partial<Record<K, DateRange>>;
}

/** True when either end of a range was supplied. */
export function hasDateRange(from?: string, to?: string): boolean {
  return dateRange(from, to) !== undefined;
}

/**
 * The window a period is compared with. Whole calendar months are compared with
 * the months before them; anything else with the same length of time before it.
 */
export function priorPeriod(period: { gte: Date; lte: Date }): { gte: Date; lte: Date } {
  const next = new Date(period.lte.getTime() + 1);
  const monthStart = (at: Date) => {
    const day = businessDay(at);
    return day.endsWith('-01') && startOfBusinessDay(day).getTime() === at.getTime() ? day : null;
  };
  const lte = new Date(period.gte.getTime() - 1);
  const from = monthStart(period.gte);
  const to = monthStart(next);
  if (!from || !to) return { gte: new Date(lte.getTime() - (period.lte.getTime() - period.gte.getTime())), lte };
  const index = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
  const first = index(from) - (index(to) - index(from));
  const month = String((first % 12) + 1).padStart(2, '0');
  return { gte: startOfBusinessDay(`${Math.floor(first / 12)}-${month}-01`), lte };
}

/** Keep only the rows whose date falls inside the range. */
export function withinRange(value: Date | string | null | undefined, range: DateRange | undefined): boolean {
  if (!range) return true;
  if (!value) return false;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return false;
  if (range.gte && d < range.gte) return false;
  if (range.lte && d > range.lte) return false;
  return true;
}
