import { RefundsService } from '../refunds/refunds.service';

/** Two "Solar kit" bundles at 500 each, holding an inverter and four panels apiece. */
function setup({ returnedBefore = 0, units = [] as { productId: string }[] } = {}) {
  const invoice = {
    id: 'i1',
    type: 'SALE',
    clientId: 'c1',
    salesOrderId: 'so1',
    total: 1000,
    shippingFee: 0,
    refunds: [],
    payments: [],
    items: [
      { id: 'b', productId: null, description: 'Solar kit', quantity: 2, unitPrice: 500, lineTotal: 1000, isComposite: true, parentItemId: null },
      { id: 'b1', productId: 'inverter', description: 'Inverter', quantity: 1, unitPrice: 300, parentItemId: 'b', product: { costPrice: 200 } },
      { id: 'b2', productId: 'panel', description: 'Panel', quantity: 4, unitPrice: 50, parentItemId: 'b', product: { costPrice: 30 } },
    ],
  };
  let saved: any;
  const prisma: any = {
    invoice: { findUnique: async () => invoice, updateMany: async () => ({ count: 1 }) },
    returnItem: { aggregate: async () => ({ _sum: { quantity: returnedBefore } }), findMany: async () => [] },
    salesOrder: { updateMany: async () => ({ count: 1 }) },
    productUnit: { findMany: async () => units, updateMany: jest.fn(async () => ({ count: units.length })) },
    refund: {
      create: async ({ data }: any) => (saved = { id: 'r1', ...data }),
      findUnique: async () => ({
        id: 'r1',
        number: 'R-1',
        status: 'APPROVED',
        invoiceId: 'i1',
        method: 'CASH',
        invoice,
        items: saved.items.create,
      }),
      updateMany: async () => ({ count: 1 }),
      update: async () => ({}),
    },
    $transaction: async (fn: any) => fn(prisma),
  };
  const stock = { adjustStock: jest.fn() };
  const svc = new RefundsService(
    prisma,
    { log: jest.fn() } as any,
    { next: async () => 'R-1' } as any,
    stock as any,
    {} as any,
  );
  const refund = (item: object) =>
    svc.create('u1', { invoiceId: 'i1', items: [{ description: 'Solar kit', quantity: 2, unitPrice: 500, ...item }] });
  return { svc, stock, prisma, refund };
}

describe('refunding a bundle', () => {
  it('puts every part back in stock', async () => {
    const { svc, stock, refund } = setup();
    const created: any = await refund({ condition: 'RESELLABLE' });
    expect(created.totalAmount).toBe(1000);
    expect(created.items.create[0].costPrice).toBe(320);

    await svc.complete('u1', 'r1', 'w1');
    const moved = stock.adjustStock.mock.calls.map(([, m]) => [m.productId, m.delta]);
    expect(moved).toEqual([['inverter', 2], ['panel', 8]]);
  });

  it('returns the serial numbers of its parts', async () => {
    const units = [{ productId: 'inverter' }, { productId: 'inverter' }];
    const { svc, prisma, refund } = setup({ units });
    await refund({ condition: 'RESELLABLE', serialNumbers: ['A', 'B'] });
    await svc.complete('u1', 'r1', 'w1');
    expect(prisma.productUnit.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'IN_STOCK', salesOrderId: null }) }),
    );
  });

  it('refuses more serials than the bundles hold', async () => {
    const { refund } = setup({ units: [{ productId: 'inverter' }, { productId: 'inverter' }] });
    await expect(refund({ quantity: 1, serialNumbers: ['A', 'B'] })).rejects.toThrow('More serial numbers');
  });

  it('refuses more bundles than are left, and a part on its own', async () => {
    const { refund, svc } = setup({ returnedBefore: 1 });
    await expect(refund({})).rejects.toThrow('exceeds invoiced quantity (2, already returned 1)');
    await expect(
      svc.create('u1', { invoiceId: 'i1', items: [{ productId: 'panel', quantity: 1, unitPrice: 50 }] }),
    ).rejects.toThrow('exceeds invoiced quantity (0');
  });
});
