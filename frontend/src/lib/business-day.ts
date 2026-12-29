/**
 * The store's calendar, the same one the server cuts its days by. A sale at
 * 01:00 in Beirut belongs to that day, whatever the device's clock is set to.
 */
export const BUSINESS_TIME_ZONE = 'Asia/Beirut';

const day = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const time = new Intl.DateTimeFormat('en-GB', { timeZone: BUSINESS_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** `YYYY-MM-DD` of the store's day that an instant falls on. */
export const businessDay = (at: Date | string): string => day.format(new Date(at));

export const businessTime = (at: Date | string): string => time.format(new Date(at));

/** Today, for a date input. */
export const todayIso = (): string => businessDay(new Date());
