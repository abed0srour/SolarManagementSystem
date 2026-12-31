/**
 * The money rules around an order: what an edit, a payment, a plan and the
 * pickup counter must refuse or keep right.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { AuditService } from './audit.service';
import { NumberingService } from './numbering.service';
import { StockService } from '../inventory/stock.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from '../payments/payments.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';

const run = pgAvailable ? describe : describe.skip;

run('money rules around an order', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let orders: SalesOrdersService;
  let invoices: InvoicesService;
  let payments: PaymentsService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE money TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/money`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    const numbering = new NumberingService(prisma);
    const stock = new StockService(prisma, audit, {} as never);
    invoices = new InvoicesService(prisma, audit, numbering);
    payments = new PaymentsService(prisma, audit, numbering, invoices);
    orders = new SalesOrdersService(prisma, audit, numbering, stock, invoices, payments);

    await inStore(async () => {
      for (const entity of ['INVOICE', 'PAYMENT'] as const) {
        await prisma.numberSequence.upsert({
          where: { tenantId_entity: { tenantId: TENANT, entity } },
          create: { entity, prefix: entity.slice(0, 3), nextNumber: 1 },
          update: {},
        });
      }
      await prisma.client.create({ data: { id: 'm-client', name: 'Money client' } });
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const order = async (id: string, status: 'PENDING' | 'CONFIRMED' | 'DELIVERED' = 'PENDING') => {
    await prisma.salesOrder.create({
      data: { id, number: id, pickupCode: id.toUpperCase(), status, clientId: 'm-client', warehouseId: 'w1', subtotal: 300, total: 300, createdById: 'u1' },
    });
    await prisma.salesOrderItem.create({ data: { salesOrderId: id, productId: 'p1', quantity: 2, unitPrice: 150, lineTotal: 300 } });
  };
  const bill = (id: string, total: number) =>
    prisma.invoice.create({ data: { id, number: id, clientId: 'm-client', subtotal: total, total, createdById: 'u1' } });
  const receive = (invoiceId: string, amount: number) =>
    payments.create('u1', { direction: 'INCOMING', invoiceId, method: 'CASH', amount } as never);
  const plan = async (invoiceId: string) =>
    (await prisma.paymentSchedule.findMany({ where: { invoiceId }, orderBy: { installmentNo: 'asc' } })).map((s) => s.status);

  it('keeps paid installments paid when the plan is edited or a payment is deleted', () =>
    inStore(async () => {
      await bill('m-plan', 300);
      const parts = [100, 100, 100].map((amount) => ({ amount, dueDate: '2027-03-01' }));
      await invoices.setSchedule('u1', 'm-plan', parts);
      await receive('m-plan', 100);
      const second = await receive('m-plan', 100);
      expect(await plan('m-plan')).toEqual(['PAID', 'PAID', 'PENDING']);

      await invoices.setSchedule('u1', 'm-plan', parts);
      expect(await plan('m-plan')).toEqual(['PAID', 'PAID', 'PENDING']);
      await payments.remove('u1', second.id);
      expect(await plan('m-plan')).toEqual(['PAID', 'PENDING', 'PENDING']);
    }), 60_000);

  it('keeps a payment that a refund has handed back', () =>
    inStore(async () => {
      await bill('m-back', 300);
      const paid = await receive('m-back', 300);
      await prisma.refund.create({
        data: { number: 'RF-1', invoiceId: 'm-back', clientId: 'm-client', status: 'COMPLETED', totalAmount: 50, cashAmount: 50, completedAt: new Date(), createdById: 'u1' },
      });
      await expect(payments.remove('u1', paid.id)).rejects.toThrow('already given this money back');
    }), 60_000);

  it('refuses a made-up exchange rate for dollars', () =>
    inStore(async () => {
      await bill('m-rate', 300);
      await expect(
        payments.create('u1', { direction: 'INCOMING', invoiceId: 'm-rate', method: 'CASH', amount: 1, exchangeRate: 90 } as never),
      ).rejects.toThrow('USD is 1');
    }), 60_000);

  it('refuses stock goods on a manual invoice', () =>
    inStore(async () => {
      await expect(
        invoices.create('u1', { clientId: 'm-client', items: [{ productId: 'p1', quantity: 1, unitPrice: 150 }] } as never),
      ).rejects.toThrow('sales order');
    }), 60_000);

  it('does not let an edit take an order below what has been paid', () =>
    inStore(async () => {
      await order('m-edit');
      await orders.pay('u1', 'm-edit', { amount: 200, method: 'CASH' });
      const items = [{ productId: 'p1', quantity: 1, unitPrice: 150 }];
      await expect(orders.update('u1', 'm-edit', { items } as never, 'ADMIN')).rejects.toThrow('already paid 200.00');
    }), 60_000);

  it('releases confirmed orders only', () =>
    inStore(async () => {
      await order('m-gone', 'DELIVERED');
      await expect(orders.claim('u1', 'M-GONE')).rejects.toThrow('already delivered');
      expect((await orders.findByPickupCode('M-GONE')).claimable).toBe(false);
      await order('m-ready', 'CONFIRMED');
      await expect(orders.claim('u1', 'M-READY')).resolves.toMatchObject({ success: true });
    }), 60_000);

  it('only shows an invoice to someone who may not raise one', () =>
    inStore(async () => {
      await order('m-print', 'CONFIRMED');
      await expect(orders.invoiceToPrint('u1', 'm-print', false)).rejects.toThrow('no invoice yet');
      const raised = await orders.invoiceToPrint('u1', 'm-print', true);
      await expect(orders.invoiceToPrint('u1', 'm-print', false)).resolves.toBe(raised);
    }), 60_000);
});
