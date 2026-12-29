import { businessDay } from './business-day';

/**
 * Which invoices and payments count on a client's books. Cancelled invoices,
 * invoices whose sales order was cancelled, and payments taken against either,
 * are all out. Shared by the statement list, its opening balance and its totals
 * so the three can never disagree.
 */
const notCancelled = {
  status: { not: 'CANCELLED' as const },
  // Invoices with no order must still pass.
  OR: [{ salesOrderId: null }, { salesOrder: { status: { not: 'CANCELLED' as const } } }],
};

export const liveInvoiceWhere = { type: 'SALE' as const, deletedAt: null, ...notCancelled };

export const livePaymentWhere = {
  OR: [{ invoiceId: null }, { invoice: { is: notCancelled } }],
};

/** A completed refund: what it took off the bill, and what it gave the client. */
export type StatementRefund = { number: string; date: Date; returned: number; givenBack: number; invoiceNumber?: string };

export type StatementInvoice = { number: string; issueDate: Date; total: unknown };
export type StatementPayment = {
  number: string;
  paymentDate: Date;
  amount: unknown;
  direction: 'INCOMING' | 'OUTGOING';
  invoice?: { number: string } | null;
};

/** Invoices first on the same day, so a same-day payment never shows an overpaid account. */
export function buildStatement(
  invoices: StatementInvoice[],
  payments: StatementPayment[],
  openingBalance = 0,
  refunds: StatementRefund[] = [],
) {
  const raw: any[] = [
    ...invoices.map((inv) => ({ type: 'INVOICE', ref: inv.number, date: inv.issueDate, debit: Number(inv.total), credit: 0 })),
    ...payments.map((p) => ({
      type: p.direction === 'OUTGOING' ? 'REFUND' : 'PAYMENT',
      ref: p.number,
      invoiceNumber: p.invoice?.number,
      date: p.paymentDate,
      debit: p.direction === 'OUTGOING' ? Number(p.amount) : 0,
      credit: p.direction === 'OUTGOING' ? 0 : Number(p.amount),
    })),
    ...refunds.flatMap((r) => [
      { type: 'RETURN', ref: r.number, invoiceNumber: r.invoiceNumber, date: r.date, debit: 0, credit: r.returned },
      ...(r.givenBack > 0
        ? [{ type: 'REFUND', ref: r.number, invoiceNumber: r.invoiceNumber, date: r.date, debit: r.givenBack, credit: 0 }]
        : []),
    ]),
  ];
  const dayKey = (d: any) => businessDay(d);
  raw.sort(
    (a, b) =>
      dayKey(a.date).localeCompare(dayKey(b.date)) ||
      (a.type === 'INVOICE' ? 0 : 1) - (b.type === 'INVOICE' ? 0 : 1) ||
      new Date(a.date).getTime() - new Date(b.date).getTime(),
  );
  let current = openingBalance;
  const entries = raw.map((r) => {
    current = current + r.debit - r.credit;
    return { ...r, runningBalance: current };
  });
  // Goods returned are not money paid, so they come off what was billed.
  const returned = refunds.reduce((s, r) => s + r.returned, 0);
  return {
    entries,
    totalBilled: entries.reduce((s, e) => s + e.debit, 0) - returned,
    totalPaid: entries.reduce((s, e) => s + e.credit, 0) - returned,
    closingBalance: current,
  };
}
