import { buildStatement, liveInvoiceWhere, livePaymentWhere } from './statement';

describe('statement filters', () => {
  it('excludes cancelled invoices and invoices of cancelled sales orders', () => {
    expect(liveInvoiceWhere.status).toEqual({ not: 'CANCELLED' });
    expect(liveInvoiceWhere.OR).toEqual([{ salesOrderId: null }, { salesOrder: { status: { not: 'CANCELLED' } } }]);
    expect(liveInvoiceWhere.deletedAt).toBeNull();
  });

  it('drops payments taken against cancelled invoices or cancelled orders, keeps unlinked ones', () => {
    expect(livePaymentWhere.OR[0]).toEqual({ invoiceId: null });
    const linked = (livePaymentWhere.OR[1] as any).invoice.is;
    expect(linked.status).toEqual({ not: 'CANCELLED' });
    expect(linked.OR[1]).toEqual({ salesOrder: { status: { not: 'CANCELLED' } } });
  });
});

describe('buildStatement', () => {
  const d = (s: string) => new Date(s);

  it('totals, count and closing balance match the rows it is given', () => {
    // The caller (query) has already removed cancelled invoices; nothing else sneaks in.
    const s = buildStatement(
      [
        { number: 'INV-1', issueDate: d('2026-01-01'), total: 100 },
        { number: 'INV-3', issueDate: d('2026-01-10'), total: 50 },
      ],
      [{ number: 'PAY-1', paymentDate: d('2026-01-05'), amount: 40, direction: 'INCOMING' }],
    );
    expect(s.entries).toHaveLength(3);
    expect(s.totalBilled).toBe(150);
    expect(s.totalPaid).toBe(40);
    expect(s.closingBalance).toBe(110);
    expect(s.entries.map((e) => e.ref)).toEqual(['INV-1', 'PAY-1', 'INV-3']);
  });

  it('a cancelled invoice (INV-2) left out of the input leaves no trace in totals', () => {
    const withCancelled = [100, 70, 50];
    const live = buildStatement(
      [
        { number: 'INV-1', issueDate: d('2026-01-01'), total: 100 },
        { number: 'INV-3', issueDate: d('2026-01-10'), total: 50 },
      ],
      [],
    );
    expect(live.totalBilled).toBe(withCancelled[0] + withCancelled[2]);
    expect(live.entries.find((e) => e.ref === 'INV-2')).toBeUndefined();
  });

  it('same-day invoice sorts before payment; refunds add to the balance; opening balance carries', () => {
    const s = buildStatement(
      [{ number: 'INV-1', issueDate: d('2026-02-01'), total: 100 }],
      [
        { number: 'PAY-1', paymentDate: d('2026-02-01'), amount: 100, direction: 'INCOMING' },
        { number: 'REF-1', paymentDate: d('2026-02-02'), amount: 20, direction: 'OUTGOING' },
      ],
      30,
    );
    expect(s.entries.map((e) => e.type)).toEqual(['INVOICE', 'PAYMENT', 'REFUND']);
    expect(s.closingBalance).toBe(50);
  });
});
