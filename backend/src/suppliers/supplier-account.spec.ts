import { settleSupplierAccount } from './suppliers.service';

/**
 * What a supplier is owed, and what they are holding.
 *
 * Two figures, reported side by side, because each one on its own has been
 * wrong in production at some point:
 *
 *  - Netting across orders (before 2c6b00b) let an overpaid order cancel a
 *    real balance on another, so the supplier total stopped agreeing with the
 *    Purchase Orders list.
 *  - Clamping per order (2c6b00b) fixed that but threw the overpayment away,
 *    which is how 700 sat unnoticed on Ofoq's PO-00005 for weeks.
 *
 * So: payable is clamped per order and matches the list; the money the clamp
 * discards comes back as credit. Nothing is netted, nothing is hidden.
 */
describe('settleSupplierAccount', () => {
  /** [total, returned, paid] per order, in the shape Prisma hands back. */
  const po = (total: number, paid: number, returned = 0) => ({
    total,
    paidAmount: paid,
    returnedAmount: returned,
  });

  describe('a single order', () => {
    it('owes the whole bill when nothing has been paid', () => {
      const acc = settleSupplierAccount([po(1000, 0)]);
      expect(acc.outstandingPayable).toBe(1000);
      expect(acc.supplierCredit).toBe(0);
      expect(acc.settled).toBe(false);
    });

    it('owes nothing once the bill is paid', () => {
      const acc = settleSupplierAccount([po(1000, 1000)]);
      expect(acc.outstandingPayable).toBe(0);
      expect(acc.settled).toBe(true);
    });

    it('takes returned goods off the bill', () => {
      // 1000 ordered, 300 sent back, 700 paid — settled, though the payments
      // do not match the order total and never will.
      const acc = settleSupplierAccount([po(1000, 700, 300)]);
      expect(acc.totalBilled).toBe(700);
      expect(acc.outstandingPayable).toBe(0);
      expect(acc.settled).toBe(true);
    });

    it('settles a fully returned order that was never paid', () => {
      const acc = settleSupplierAccount([po(500, 0, 500)]);
      expect(acc.totalBilled).toBe(0);
      expect(acc.outstandingPayable).toBe(0);
      expect(acc.settled).toBe(true);
    });
  });

  describe('across orders — the rule 2c6b00b established', () => {
    it('does not let an overpaid order cancel a balance owed on another', () => {
      /*
       * The Ofoq case, from real data. PO-00005 bills 230 and was paid 930;
       * PO-00024 bills 1680 and was never paid. Payable stays 1680 so it
       * still equals the Purchase Orders list's own remaining column, and
       * the 700 is reported separately rather than netted away.
       */
      const acc = settleSupplierAccount([po(230, 930), po(1680, 0)]);
      expect(acc.outstandingPayable).toBe(1680);
      expect(acc.supplierCredit).toBe(700);
      expect(acc.settled).toBe(false);
    });

    it('reports the overpayment even when everything else is settled', () => {
      const acc = settleSupplierAccount([po(230, 930), po(1680, 1680)]);
      expect(acc.outstandingPayable).toBe(0);
      expect(acc.supplierCredit).toBe(700);
      // Nothing is owed, so the account is settled — the credit is money the
      // supplier holds, not a debt in either direction.
      expect(acc.settled).toBe(true);
    });

    it('sums what is owed across several unpaid orders', () => {
      const acc = settleSupplierAccount([po(100, 0), po(200, 50), po(300, 300)]);
      expect(acc.outstandingPayable).toBe(250);
      expect(acc.supplierCredit).toBe(0);
    });
  });

  describe('money with no order behind it', () => {
    it('takes a deposit off what is owed', () => {
      // Nothing to clamp it against per order, so it comes off the total.
      const acc = settleSupplierAccount([po(1000, 0)], { onAccountPaid: 400 });
      expect(acc.outstandingPayable).toBe(600);
      expect(acc.totalPaid).toBe(400);
      expect(acc.supplierCredit).toBe(0);
    });

    it('turns a deposit beyond the balance into credit', () => {
      const acc = settleSupplierAccount([po(1000, 0)], { onAccountPaid: 1500 });
      expect(acc.outstandingPayable).toBe(0);
      expect(acc.supplierCredit).toBe(500);
      expect(acc.settled).toBe(true);
    });

    it('counts a refund received as money that came back', () => {
      // An INCOMING payment on account arrives negative, so it increases
      // what is still owed rather than reducing it.
      const acc = settleSupplierAccount([po(1000, 0)], { onAccountPaid: -200 });
      expect(acc.outstandingPayable).toBe(1200);
    });

    it('takes a standalone return off what is owed', () => {
      const acc = settleSupplierAccount([po(1000, 0)], { standaloneReturned: 250 });
      expect(acc.outstandingPayable).toBe(750);
      expect(acc.totalReturned).toBe(250);
      expect(acc.totalBilled).toBe(750);
    });

    it('keeps an order-level overpayment separate from an on-account deposit', () => {
      const acc = settleSupplierAccount([po(230, 930), po(1680, 0)], { onAccountPaid: 500 });
      expect(acc.outstandingPayable).toBe(1180);
      expect(acc.supplierCredit).toBe(700);
      expect(acc.totalPaid).toBe(1430);
    });
  });

  describe('bookkeeping', () => {
    it('has an empty account when there are no orders at all', () => {
      const acc = settleSupplierAccount([]);
      expect(acc).toEqual({
        totalPurchased: 0,
        totalReturned: 0,
        totalBilled: 0,
        totalPaid: 0,
        outstandingPayable: 0,
        supplierCredit: 0,
        settled: true,
      });
    });

    it('reports a sub-cent remainder as nothing, not as one cent', () => {
      // round2 takes half a cent *up* to a whole one, so rounding before
      // deciding left a supplier paid to the last cent owing 0.01 forever.
      const acc = settleSupplierAccount([po(100.01, 100.005)]);
      expect(acc.outstandingPayable).toBe(0);
      expect(acc.settled).toBe(true);
    });

    it('handles the Decimal-ish strings Prisma returns', () => {
      const acc = settleSupplierAccount([
        { total: '230.00', paidAmount: '930.00', returnedAmount: '0.00' },
      ]);
      expect(acc.supplierCredit).toBe(700);
      expect(acc.totalPurchased).toBe(230);
    });

    it('treats a missing returnedAmount as zero', () => {
      const acc = settleSupplierAccount([{ total: 100, paidAmount: 40 }]);
      expect(acc.outstandingPayable).toBe(60);
    });
  });
});
