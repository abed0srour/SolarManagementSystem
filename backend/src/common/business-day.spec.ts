import { businessDay, endOfBusinessDay, startOfBusinessDay } from './business-day';

describe('the store calendar', () => {
  it('puts a sale just after midnight in Beirut on that day', () => {
    expect(businessDay('2026-01-15T22:30:00.000Z')).toBe('2026-01-16');
    expect(businessDay('2026-07-15T21:30:00.000Z')).toBe('2026-07-16');
    expect(businessDay('2026-07-15T20:59:59.000Z')).toBe('2026-07-15');
  });

  it.each(['2026-01-15', '2026-03-28', '2026-03-29', '2026-07-15', '2026-10-24', '2026-10-25', '2026-12-31'])(
    'starts and ends %s where the neighbouring days stop and begin, through both clock changes',
    (day) => {
      const start = startOfBusinessDay(day);
      const end = endOfBusinessDay(day);
      expect(businessDay(start)).toBe(day);
      expect(businessDay(end)).toBe(day);
      expect(businessDay(new Date(start.getTime() - 1))).not.toBe(day);
      expect(businessDay(new Date(end.getTime() + 1))).not.toBe(day);
    },
  );
});
