import type { Prisma } from '@prisma/client';
import { round2 } from './calc';

export interface SaleRefund {
  id: string;
  method: string;
  totalAmount: unknown;
  createdAt: Date;
  /** Set on refunds that recorded what they gave back. */
  completedAt?: Date | null;
  cashAmount?: unknown;
  creditAmount?: unknown;
}

export interface SalePayment {
  direction: string;
  amount: unknown;
  exchangeRate?: unknown;
  createdAt: Date;
}

/** Money in less money given back, in the invoice's currency. */
function netPaid(invoice: { exchangeRate?: unknown }, payments: SalePayment[]): number {
  return payments.reduce(
    (sum, p) =>
      sum + ((p.direction === 'INCOMING' ? 1 : -1) * Number(p.amount) * Number(p.exchangeRate ?? 1)) / Number(invoice.exchangeRate || 1),
    0,
  );
}

/**
 * What each completed refund of one sale actually handed back, as cash or as
 * store credit.
 *
 * A refund first comes off whatever the customer still owes. Only money they had
 * paid beyond the smaller bill can go back to them, so refunding a sale that was
 * never paid for moves no cash. A refund recorded this on completion; for an
 * older one it is worked out here.
 */
export function refundedMoney(
  invoice: { total: unknown; exchangeRate?: unknown },
  refunds: SaleRefund[],
  payments: SalePayment[],
): Map<string, number> {
  const given = new Map<string, number>();
  let returned = 0;
  let handedBack = 0;
  const when = (r: SaleRefund) => (r.completedAt ?? r.createdAt).getTime();

  for (const refund of [...refunds].sort((a, b) => when(a) - when(b))) {
    const amount = Number(refund.totalAmount);
    returned += amount;
    let money: number;
    // An exchange hands nothing back, but the money it used is spoken for.
    if (refund.completedAt && refund.method !== 'EXCHANGE') {
      money = round2(Number(refund.cashAmount ?? 0) + Number(refund.creditAmount ?? 0));
    } else if (refund.method === 'STORE_CREDIT') {
      // Older credit refunds put their whole amount on the client's account.
      money = amount;
    } else {
      // As it stood when the refund was raised; a later payment pays the smaller bill.
      const paid = netPaid(invoice, payments.filter((p) => p.createdAt <= (refund.completedAt ?? refund.createdAt)));
      const overpaid = paid - Math.max(0, Number(invoice.total) - returned) - handedBack;
      money = round2(Math.min(amount, Math.max(0, overpaid)));
    }
    given.set(refund.id, money);
    handedBack += money;
  }
  return given;
}

/**
 * How a new refund of `amount` divides: what clears debt, and what there is to
 * hand back. `earlier` are the sale's other completed refunds.
 */
export function refundSplit(
  invoice: { total: unknown; exchangeRate?: unknown },
  earlier: SaleRefund[],
  payments: SalePayment[],
  amount: number,
): { owed: number; handBack: number } {
  const given = [...refundedMoney(invoice, earlier, payments).values()].reduce((s, v) => s + v, 0);
  const returned = earlier.reduce((s, r) => s + Number(r.totalAmount), 0);
  const paid = netPaid(invoice, payments);
  const owed = round2(Math.max(0, Number(invoice.total) - returned - (paid - given)));
  const overpaid = paid - Math.max(0, Number(invoice.total) - returned - amount) - given;
  return { owed, handBack: round2(Math.min(amount, Math.max(0, overpaid))) };
}

/** What completed refunds have taken off each of these invoices. */
export async function completedRefunds(db: Prisma.TransactionClient, invoiceIds: string[]): Promise<Map<string, number>> {
  const rows = await db.refund.findMany({
    where: { invoiceId: { in: invoiceIds }, deletedAt: null, status: 'COMPLETED' },
    select: { invoiceId: true, totalAmount: true },
  });
  const out = new Map<string, number>();
  for (const r of rows) out.set(r.invoiceId, round2((out.get(r.invoiceId) ?? 0) + Number(r.totalAmount)));
  return out;
}
