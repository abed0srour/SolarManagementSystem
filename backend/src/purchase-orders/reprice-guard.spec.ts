import { strandedByReprice } from './purchase-orders.service';

/**
 * Re-pricing a purchase order below what has been paid on it.
 *
 * Reconstructed from a real case: PO-00005 was created, paid 930, then
 * corrected down to 230 ninety-eight seconds later. The payment stayed. The
 * order read as PAID because a per-order balance clamps at zero, and the only
 * visible effect was the supplier's account coming out 700 short of what the
 * individual orders added up to.
 */
describe('strandedByReprice', () => {
  const po = (paidAmount: number, returnedAmount = 0) => ({ paidAmount, returnedAmount });

  it('strands nothing when the order has never been paid', () => {
    // The ordinary case, and the one that must never be blocked: an unpaid
    // order is edited freely, up or down.
    expect(strandedByReprice(po(0), 230)).toBe(0);
    expect(strandedByReprice(po(0), 99999)).toBe(0);
  });

  it('strands nothing when the new total still covers what was paid', () => {
    expect(strandedByReprice(po(500), 500)).toBe(0);
    expect(strandedByReprice(po(500), 800)).toBe(0);
  });

  it('catches the PO-00005 case', () => {
    expect(strandedByReprice(po(930), 230)).toBe(700);
  });

  it('measures against the bill after returns, not the raw total', () => {
    // 300 sent back and 700 paid: re-pricing to 900 bills 900 - 300 = 600,
    // leaving 100 of the payment against nothing.
    expect(strandedByReprice(po(700, 300), 900)).toBe(100);
    expect(strandedByReprice(po(700, 300), 700)).toBe(300);
    expect(strandedByReprice(po(700, 300), 1000)).toBe(0);
  });

  it('never reports a negative amount', () => {
    expect(strandedByReprice(po(100), 1000)).toBe(0);
  });

  it('handles Decimal-ish string inputs, as Prisma returns them', () => {
    expect(strandedByReprice({ paidAmount: '930.00', returnedAmount: '0.00' }, 230)).toBe(700);
  });

  it('rounds to cents rather than trailing float dust', () => {
    expect(strandedByReprice(po(100.1), 100)).toBe(0.1);
  });
});
