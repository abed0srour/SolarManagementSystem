import { editedDate } from './edited-date';

describe('a date in an edit', () => {
  it('is emptied by null', () => expect(editedDate(null)).toBeNull());
  it('is set by a value', () => expect(editedDate('2026-12-30')).toEqual(new Date('2026-12-30')));
  it('is left alone when nothing, or nothing useful, is sent', () => {
    expect(editedDate(undefined)).toBeUndefined();
    expect(editedDate('')).toBeUndefined();
  });
});
