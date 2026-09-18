import { dateRange, dateWhere, hasDateRange, withinRange } from './date-range';

describe('dateRange', () => {
  it('is undefined when neither end is given, so an absent filter means all of it', () => {
    expect(dateRange()).toBeUndefined();
    expect(dateRange('', '')).toBeUndefined();
  });

  it('widens `to` to the end of its day', () => {
    // The whole point: a `to` left at midnight silently drops everything that
    // happened on the last day of the range.
    const range = dateRange('2026-03-01', '2026-03-31')!;
    expect(range.gte!.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(range.lte!.toISOString()).toBe('2026-03-31T23:59:59.999Z');
  });

  it('reads a single date as that whole day', () => {
    const range = dateRange('2026-03-15', '2026-03-15')!;
    expect(range.gte!.toISOString()).toBe('2026-03-15T00:00:00.000Z');
    expect(range.lte!.toISOString()).toBe('2026-03-15T23:59:59.999Z');
  });

  it('accepts one end on its own', () => {
    expect(dateRange('2026-03-01')).toEqual({ gte: new Date('2026-03-01T00:00:00.000Z') });
    expect(dateRange(undefined, '2026-03-01')).toEqual({ lte: new Date('2026-03-01T23:59:59.999Z') });
  });

  it('reads a backwards range the way it was plainly meant', () => {
    const range = dateRange('2026-03-31', '2026-03-01')!;
    expect(range.gte!.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(range.lte!.toISOString()).toBe('2026-03-31T23:59:59.999Z');
  });

  it('ignores a value that is not a date rather than filtering on NaN', () => {
    expect(dateRange('not-a-date')).toBeUndefined();
    expect(dateRange('not-a-date', '2026-03-01')).toEqual({ lte: new Date('2026-03-01T23:59:59.999Z') });
  });

  it('takes a full timestamp as given', () => {
    const range = dateRange('2026-03-01T14:00:00.000Z')!;
    expect(range.gte!.toISOString()).toBe('2026-03-01T14:00:00.000Z');
  });
});

describe('dateWhere', () => {
  it('adds nothing when there is no range, so it can always be spread', () => {
    expect(dateWhere('orderDate')).toEqual({});
  });

  it('names the column it was asked for', () => {
    expect(dateWhere('orderDate', '2026-03-01')).toEqual({
      orderDate: { gte: new Date('2026-03-01T00:00:00.000Z') },
    });
  });
});

describe('withinRange', () => {
  const range = dateRange('2026-03-01', '2026-03-31');

  it('keeps everything when there is no range', () => {
    expect(withinRange(new Date(), undefined)).toBe(true);
  });

  it('includes both ends', () => {
    expect(withinRange('2026-03-01T00:00:00.000Z', range)).toBe(true);
    expect(withinRange('2026-03-31T23:59:59.000Z', range)).toBe(true);
  });

  it('excludes either side', () => {
    expect(withinRange('2026-02-28T23:59:59.999Z', range)).toBe(false);
    expect(withinRange('2026-04-01T00:00:00.000Z', range)).toBe(false);
  });

  it('excludes a missing date once a range is being applied', () => {
    expect(withinRange(null, range)).toBe(false);
  });
});

describe('hasDateRange', () => {
  it('reports whether either end was supplied', () => {
    expect(hasDateRange()).toBe(false);
    expect(hasDateRange('2026-03-01')).toBe(true);
    expect(hasDateRange(undefined, '2026-03-01')).toBe(true);
  });
});
