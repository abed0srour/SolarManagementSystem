import { QuotationsService } from '../quotations/quotations.service';
import { RefundsService } from '../refunds/refunds.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';

/**
 * Two requests can both read a record before either writes it. The stub below
 * reproduces that: reads always answer with the old state, while `updateMany`
 * applies its `where` to the current one, as the database does.
 */
function row(initial: Record<string, any>) {
  const current = { ...initial };
  const fits = (where: any) =>
    Object.entries(where).every(([key, want]: [string, any]) => {
      if (want && typeof want === 'object' && want.in) return want.in.includes(current[key]);
      if (want && typeof want === 'object' && want.notIn) return !want.notIn.includes(current[key]);
      return current[key] === want;
    });
  return {
    current,
    delegate: {
      findUnique: async () => ({ ...initial }),
      findFirst: async () => ({ ...initial }),
      updateMany: async ({ where, data }: any) => {
        if (!fits(where)) return { count: 0 };
        Object.assign(current, data);
        return { count: 1 };
      },
    },
  };
}

const withTransaction = (prisma: any) => Object.assign(prisma, { $transaction: async (fn: any) => fn(prisma) });
const audit = { log: jest.fn() } as any;

/** Runs the same action twice at once and reports how many got through. */
async function twice(action: () => Promise<unknown>) {
  const results = await Promise.allSettled([action(), action()]);
  return results.filter((r) => r.status === 'fulfilled').length;
}

describe('an action sent twice runs once', () => {
  it('confirming an order takes the stock once', async () => {
    const order = row({
      id: 'so1',
      number: 'SO-1',
      status: 'PENDING',
      warehouseId: 'w1',
      client: { creditLimit: 0 },
      items: [{ id: 'l1', productId: 'p1', quantity: 2, parentItemId: null, isComposite: false, product: {} }],
    });
    const stock = { adjustStock: jest.fn() };
    const svc = new SalesOrdersService(
      withTransaction({ salesOrder: order.delegate }) as any,
      audit,
      {} as any,
      stock as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(svc as any, 'autoInvoice').mockResolvedValue(undefined);
    jest.spyOn(svc, 'findOne').mockResolvedValue({} as any);

    expect(await twice(() => svc.confirm('u1', 'so1'))).toBe(1);
    expect(stock.adjustStock).toHaveBeenCalledTimes(1);
  });

  it('completing a refund gives the store credit once', async () => {
    const refund = row({ id: 'r1', number: 'R-1', deletedAt: null, status: 'APPROVED', method: 'STORE_CREDIT', totalAmount: 40, clientId: 'c1', items: [] });
    const client = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) };
    // The sale behind it was paid in full, so the whole refund goes to credit.
    const sale = { total: 40, refunds: [], payments: [{ direction: 'INCOMING', amount: 40, createdAt: new Date() }] };
    const invoice = { updateMany: async () => ({ count: 1 }), findUnique: async () => sale };
    const storeCreditEntry = { create: jest.fn() };
    const prisma = withTransaction({ refund: { ...refund.delegate, update: async () => ({}) }, client, invoice, storeCreditEntry });
    const svc = new RefundsService(prisma as any, audit, {} as any, {} as any, {} as any);
    jest.spyOn(svc as any, 'closeOutOrder').mockResolvedValue(undefined);
    jest.spyOn(svc, 'findOne').mockResolvedValue({} as any);

    expect(await twice(() => svc.complete('u1', 'r1', 'w1'))).toBe(1);
    expect(client.updateMany).toHaveBeenCalledTimes(1);
  });

  it('a refund cannot be both approved and rejected', async () => {
    const refund = row({ id: 'r1', number: 'R-1', deletedAt: null, status: 'PENDING' });
    const svc = new RefundsService({ refund: refund.delegate } as any, audit, {} as any, {} as any, {} as any);

    const results = await Promise.allSettled([svc.approve('u1', 'r1'), svc.reject('u2', 'r1')]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(refund.current.status).toBe('APPROVED');
  });

  it('converting a quotation makes one order', async () => {
    const orders: any[] = [];
    const prisma: any = {
      quotation: row({ id: 'q1', status: 'SENT', deletedAt: null, items: [] }).delegate,
      salesOrder: {
        findFirst: async () => orders[0] ?? null,
        create: async () => {
          orders.push({ id: 'so1', number: 'SO-1', items: [] });
          return orders[0];
        },
      },
      salesOrderItem: { create: jest.fn(), createMany: jest.fn() },
    };
    // Stands in for the quotation's row lock: the second transaction starts
    // only once the first has finished, as it would in Postgres.
    let queue: Promise<unknown> = Promise.resolve();
    prisma.$transaction = (fn: any) => {
      const next = queue.then(() => fn(prisma));
      queue = next.catch(() => undefined);
      return next;
    };
    const svc = new QuotationsService(prisma as any, audit, { next: async () => 'SO-1' } as any);

    await twice(() => svc.convertToOrder('u1', 'q1', 'w1'));

    expect(orders).toHaveLength(1);
  });
});
