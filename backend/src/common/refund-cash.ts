import { round2 } from './calc';

export interface SaleRefund {
  id: string;
  method: string;
  totalAmount: unknown;
  createdAt: Date;
}

export interface SalePayment {
  direction: string;
  amount: unknown;
  exchangeRate?: unknown;
  createdAt: Date;
}

/**
 * What each completed refund of one sale actually handed back.
 *
 * A refund first comes off whatever the customer still owes. Only money they had
 * paid beyond the smaller bill can go back to them, so refunding a sale that was
 * never paid for moves no cash.
 */
export function refundedMoney(
  invoice: { total: unknown; exchangeRate?: unknown },
  refunds: SaleRefund[],
  payments: SalePayment[],
): Map<string, number> {
  const given = new Map<string, number>();
  let returned = 0;
  let handedBack = 0;

  for (const refund of [...refunds].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const amount = Number(refund.totalAmount);
    returned += amount;
    // As it stood when the refund was raised; a later payment pays the smaller bill.
    const paid = payments
      .filter((p) => p.createdAt <= refund.createdAt)
      .reduce(
        (sum, p) =>
          sum + ((p.direction === 'INCOMING' ? 1 : -1) * Number(p.amount) * Number(p.exchangeRate ?? 1)) / Number(invoice.exchangeRate || 1),
        0,
      );
    const overpaid = paid - Math.max(0, Number(invoice.total) - returned) - handedBack;
    const money = round2(Math.min(amount, Math.max(0, overpaid)));
    given.set(refund.id, money);
    handedBack += money;
  }
  return given;
}
