/**
 * The store's calendar. A sale at 01:00 in Beirut belongs to that day, although
 * the server's clock still reads the day before.
 */
export const BUSINESS_TIME_ZONE = 'Asia/Beirut';

const parts = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const wall = (at: Date) => Object.fromEntries(parts.formatToParts(at).map((p) => [p.type, p.value]));

/** `YYYY-MM-DD` of the store's day that an instant falls on. */
export function businessDay(at: Date | string): string {
  const w = wall(new Date(at));
  return `${w.year}-${w.month}-${w.day}`;
}

/** How far the store's clock is ahead of UTC at that instant. */
function offsetAt(ms: number): number {
  const w = wall(new Date(ms));
  return Date.UTC(+w.year, +w.month - 1, +w.day, +w.hour, +w.minute, +w.second) - Math.floor(ms / 1000) * 1000;
}

/** The first instant of the store's day `YYYY-MM-DD`. */
export function startOfBusinessDay(day: string): Date {
  const utc = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(utc)) return new Date(NaN);
  let at = utc - offsetAt(utc - offsetAt(utc));
  // Clocks here go forward at midnight, so on that day 00:00 does not exist.
  if (businessDay(new Date(at)) < new Date(utc).toISOString().slice(0, 10)) at += 3600_000;
  return new Date(at);
}

/** The last instant of the store's day `YYYY-MM-DD`. */
export function endOfBusinessDay(day: string): Date {
  const next = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000);
  if (Number.isNaN(next.getTime())) return next;
  return new Date(startOfBusinessDay(next.toISOString().slice(0, 10)).getTime() - 1);
}
