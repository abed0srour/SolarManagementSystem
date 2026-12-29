import { InvoicesService } from '../invoices/invoices.service';
import { ReportsService } from '../reports/reports.service';

/**
 * Deleting an invoice or payment only stamps `deletedAt`, so every query that
 * adds money up has to leave those rows out itself. No database here; a stub
 * Prisma applies the `deletedAt` filter the way the real one would.
 */
function stubPrisma(rows: Record<string, any[]> = {}) {
  const calls: { model: string; op: string; where: any }[] = [];
  const live = (model: string, where: any) =>
    (rows[model] ?? []).filter((r) => !(where && where.deletedAt === null && r.deletedAt));
  const sum = (list: any[], field: string) => list.reduce((s, r) => s + Number(r[field] ?? 0), 0);
  const models = new Proxy({} as any, {
    get: (_target, model: string) =>
      new Proxy({} as any, {
        get: (_t, op: string) => async (args: any = {}) => {
          calls.push({ model, op, where: args.where });
          const found = live(model, args.where);
          if (op === 'aggregate')
            return { _sum: { total: sum(found, 'total'), paidAmount: sum(found, 'paidAmount') } };
          if (op === 'count') return found.length;
          return found;
        },
      }),
  });
  return { prisma: models, calls };
}

const deleted = new Date('2026-01-02');

describe('deleted records are left out of totals', () => {
  it('cash flow ignores a deleted payment', async () => {
    const { prisma } = stubPrisma({
      payment: [
        { direction: 'INCOMING', method: 'CASH', amount: 100, paymentDate: new Date('2026-01-01'), deletedAt: null },
        { direction: 'INCOMING', method: 'CASH', amount: 70, paymentDate: new Date('2026-01-01'), deletedAt: deleted },
        { direction: 'OUTGOING', method: 'CASH', amount: 30, paymentDate: new Date('2026-01-01'), deletedAt: deleted },
      ],
    });

    const flow: any = await new ReportsService(prisma).cashFlow('2026-01-01', '2026-01-31');

    expect(flow.totalIn).toBe(100);
    expect(flow.totalOut).toBe(0);
  });

  it('receivables and payables skip deleted invoices', async () => {
    const { prisma } = stubPrisma({
      invoice: [{ id: 'i1', total: 50, paidAmount: 0, deletedAt: deleted }],
    });
    const reports = new ReportsService(prisma);

    expect(await reports.receivables()).toEqual([]);
    expect(await reports.payables()).toEqual([]);
  });

  it('every dashboard, product profit and reorder query on invoices filters them', async () => {
    const { prisma, calls } = stubPrisma();
    const reports = new ReportsService(prisma);

    await reports.dashboard('2026-01-01', '2026-01-31');
    await reports.profitByProduct('2026-01-01', '2026-01-31');
    await reports.reorderSuggestions();

    const unfiltered = calls.filter(
      (c) =>
        (c.model === 'invoice' && c.where?.deletedAt !== null) ||
        (c.model === 'invoiceItem' && c.where?.invoice?.deletedAt !== null),
    );
    expect(calls.some((c) => c.model === 'invoice')).toBe(true);
    expect(unfiltered).toEqual([]);
  });

  it('billing an order again does not subtract its deleted invoice', async () => {
    const { prisma, calls } = stubPrisma({
      invoice: [{ total: 500, deletedAt: deleted }],
    });
    const orders: any = new Proxy(prisma, {
      get: (target, model: string) =>
        model === '$transaction'
          ? async (fn: any) => fn(orders)
          : model === 'salesOrder'
          ? {
              updateMany: async () => ({ count: 1 }),
              findUnique: async () => ({ id: 'so1', number: 'SO-1', status: 'CONFIRMED', clientId: 'c1', total: 500, items: [] }),
            }
          : target[model],
    });
    const invoices = new InvoicesService(orders as any, { log: jest.fn() } as any, {} as any);
    jest.spyOn(invoices, 'createIn').mockResolvedValue({ id: 'inv2', subtotal: 500, total: 500, issueDate: deleted } as any);
    jest.spyOn(invoices, 'findOne').mockResolvedValue({ id: 'inv2' } as any);

    await invoices.fromSalesOrder('u1', 'so1', {});

    // A credit line would be an invoiceItem.create taking the old 500 back off.
    expect(calls.filter((c) => c.model === 'invoiceItem' && c.op === 'create')).toEqual([]);
  });
});
