import { refundedMoney } from './refund-cash';

const at = (day: number) => new Date(Date.UTC(2026, 0, day));
const refund = (id: string, totalAmount: number, day: number, method = 'CASH') => ({ id, method, totalAmount, createdAt: at(day) });
const paid = (amount: number, day: number, direction = 'INCOMING') => ({ direction, amount, createdAt: at(day) });
const money = (total: number, refunds: ReturnType<typeof refund>[], payments: ReturnType<typeof paid>[]) =>
  Object.fromEntries(refundedMoney({ total }, refunds, payments));

describe('what a refund hands back', () => {
  it('gives back nothing for a sale that was never paid', () => {
    expect(money(100, [refund('a', 100, 2)], [])).toEqual({ a: 0 });
  });

  it('gives the whole amount back on a sale paid in full', () => {
    expect(money(1350, [refund('a', 220, 2)], [paid(1350, 1)])).toEqual({ a: 220 });
  });

  it('comes off what is still owed first', () => {
    expect(money(100, [refund('a', 50, 2)], [paid(70, 1)])).toEqual({ a: 20 });
  });

  it('counts what an earlier refund already gave back', () => {
    expect(money(600, [refund('b', 200, 3), refund('a', 200, 2)], [paid(600, 1)])).toEqual({ a: 200, b: 200 });
    expect(money(600, [refund('a', 200, 2), refund('b', 200, 3)], [paid(200, 1)])).toEqual({ a: 0, b: 0 });
  });

  it('counts value returned as store credit as already given', () => {
    expect(money(100, [refund('a', 60, 2, 'STORE_CREDIT'), refund('b', 40, 3)], [paid(100, 1)])).toEqual({ a: 60, b: 40 });
  });

  it('ignores money paid after the refund, which pays the smaller bill', () => {
    expect(money(1875, [refund('a', 675, 2)], [paid(1200, 3)])).toEqual({ a: 0 });
  });
});
