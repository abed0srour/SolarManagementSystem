import { priorPeriod } from './date-range';
import { businessDay, endOfBusinessDay, startOfBusinessDay } from './business-day';

const days = (from: string, to: string) => {
  const p = priorPeriod({ gte: startOfBusinessDay(from), lte: endOfBusinessDay(to) });
  return [businessDay(p.gte), businessDay(p.lte)];
};

describe('the period compared with', () => {
  it('is the calendar month before a whole month, whatever its length', () => {
    expect(days('2027-03-01', '2027-03-31')).toEqual(['2027-02-01', '2027-02-28']);
    expect(days('2027-01-01', '2027-01-31')).toEqual(['2026-12-01', '2026-12-31']);
    expect(days('2027-04-01', '2027-06-30')).toEqual(['2027-01-01', '2027-03-31']);
  });

  it('is the same number of days before anything else', () => {
    expect(days('2027-03-08', '2027-03-14')).toEqual(['2027-03-01', '2027-03-07']);
  });
});
