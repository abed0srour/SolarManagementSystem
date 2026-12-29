import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from '../payments/payments.service';

/**
 * Two requests sent together both read before either writes, so the early check
 * passes for both. Only what comes after the row lock, which lets one through at
 * a time, can refuse the second.
 */
function stub(invoiceStart: Record<string, any> = {}, storeCredit = 0) {
  const start = { id: 'i1', type: 'SALE', status: 'UNPAID', clientId: 'c1', total: 100, paidAmount: 0, deletedAt: null, ...invoiceStart };
  const invoice = { ...start };
  const client = { id: 'c1', storeCredit };
  const payments: any[] = [];
  const tx: any = {
    invoice: {
      findUnique: async () => ({ ...invoice, payments: payments.filter((p) => !p.deletedAt) }),
      update: async ({ data }: any) => Object.assign(invoice, data),
    },
    client: {
      findUnique: async () => ({ ...client }),
      updateMany: async ({ where, data }: any) => {
        if (where.storeCredit && client.storeCredit < where.storeCredit.gte) return { count: 0 };
        client.storeCredit += data.storeCredit.increment;
        return { count: 1 };
      },
    },
    refund: { findMany: async () => [] },
    storeCreditEntry: { create: async () => ({}) },
    payment: {
      create: async ({ data }: any) => {
        const p = { id: `p${payments.length + 1}`, exchangeRate: 1, deletedAt: null, ...data };
        payments.push(p);
        return p;
      },
      updateMany: async ({ where, data }: any) => {
        const p = payments.find((x) => x.id === where.id && !x.deletedAt);
        if (p) Object.assign(p, data);
        return { count: p ? 1 : 0 };
      },
    },
    paymentSchedule: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
  };
  // Writing to the invoice locks it until the transaction ends, as in the database.
  let lockedUntil: Promise<unknown> = Promise.resolve();
  const transaction = async (fn: any) => {
    let release: (() => void) | undefined;
    const lock = async () => {
      if (release) return { count: 1 };
      const earlier = lockedUntil;
      lockedUntil = new Promise<void>((resolve) => (release = resolve));
      await earlier;
      return { count: 1 };
    };
    try {
      return await fn({ ...tx, invoice: { ...tx.invoice, updateMany: lock } });
    } finally {
      release?.();
    }
  };
  const prisma: any = {
    payment: { findUnique: async ({ where }: any) => ({ ...payments.find((p) => p.id === where.id), deletedAt: null }) },
    $transaction: transaction,
  };
  const audit = { log: jest.fn() } as any;
  const numbering = { next: async () => 'PAY-1' } as any;
  const invoices = new InvoicesService(prisma, audit, numbering);
  const service = new PaymentsService(prisma, audit, numbering, invoices);
  jest.spyOn(service, 'findOne').mockResolvedValue({} as any);
  return { service, invoice, client, payments };
}

const pay = (service: PaymentsService, extra: Record<string, any> = {}) =>
  service.create('u1', { direction: 'INCOMING', invoiceId: 'i1', method: 'CASH', amount: 80, ...extra });

describe('payment checks', () => {
  it('two payments at once cannot exceed the invoice', async () => {
    const { service, invoice, payments } = stub();

    const results = await Promise.allSettled([pay(service), pay(service)]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(payments).toHaveLength(1);
    expect(invoice.paidAmount).toBe(80);
  });

  it("refuses another client's name on an invoice", async () => {
    const { service } = stub({}, 500);

    await expect(pay(service, { clientId: 'c2', method: 'STORE_CREDIT' })).rejects.toThrow('different client');
  });

  it('store credit cannot be spent twice', async () => {
    const { service, client } = stub({ total: 500 }, 100);

    const results = await Promise.allSettled([pay(service, { method: 'STORE_CREDIT' }), pay(service, { method: 'STORE_CREDIT' })]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(client.storeCredit).toBe(20);
  });

  it('money given back lowers what was paid, up to what was received', async () => {
    const { service, invoice } = stub();
    await pay(service);

    await expect(pay(service, { direction: 'OUTGOING', amount: 90 })).rejects.toThrow('more than has been paid');
    await pay(service, { direction: 'OUTGOING', amount: 30 });

    expect(invoice.paidAmount).toBe(50);
  });

  it('money out settles a purchase invoice', async () => {
    const { service, invoice } = stub({ type: 'PURCHASE', clientId: null });

    await pay(service, { direction: 'OUTGOING' });

    expect(invoice.paidAmount).toBe(80);
  });

  it('a payment can only be deleted once', async () => {
    const { service, client } = stub({}, 100);
    await pay(service, { method: 'STORE_CREDIT' });

    const results = await Promise.allSettled([service.remove('u1', 'p1'), service.remove('u1', 'p1')]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(client.storeCredit).toBe(100);
  });
});
