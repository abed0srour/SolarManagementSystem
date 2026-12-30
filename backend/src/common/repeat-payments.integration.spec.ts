/**
 * A payment sent twice with the same request id is recorded once, against a
 * real database: the protection rests on the payment's primary key and on row
 * locks, which stubs do not have.
 */
import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { AuditService } from './audit.service';
import { NumberingService } from './numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from '../payments/payments.service';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';

const run = pgAvailable ? describe : describe.skip;

run('a payment sent twice', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let payments: PaymentsService;
  let salesOrders: SalesOrdersService;
  let purchaseOrders: PurchaseOrdersService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE repeats TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/repeats`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    const numbering = new NumberingService(prisma);
    const invoices = new InvoicesService(prisma, audit, numbering);
    payments = new PaymentsService(prisma, audit, numbering, invoices);
    salesOrders = new SalesOrdersService(prisma, audit, numbering, {} as never, invoices, payments);
    purchaseOrders = new PurchaseOrdersService(prisma, audit, numbering, {} as never);

    await inStore(async () => {
      for (const entity of ['PAYMENT', 'INVOICE']) {
        await prisma.numberSequence.upsert({
          where: { tenantId_entity: { tenantId: TENANT, entity } },
          create: { entity, prefix: entity.slice(0, 3), nextNumber: 1 },
          update: {},
        });
      }
      await prisma.client.create({ data: { id: 'rp-client', name: 'Repeat client' } });
      await prisma.supplier.create({ data: { id: 'rp-supplier', name: 'Supplier' } });
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const invoice = (id: string, total: number, salesOrderId?: string) =>
    prisma.invoice.create({
      data: { id, number: id, type: 'SALE', clientId: 'rp-client', salesOrderId, subtotal: total, total, createdById: 'u1' },
    });
  const paid = async (where: object) => {
    const rows = await prisma.payment.findMany({ where });
    return rows.map((p) => Number(p.amount));
  };

  it('records one part payment on an invoice, sent again or at the same moment', () =>
    inStore(async () => {
      await invoice('rp-inv', 100);
      const dto = { requestId: randomUUID(), direction: 'INCOMING' as const, invoiceId: 'rp-inv', method: 'CASH' as const, amount: 40 };
      const [a, b] = await Promise.all([payments.create('u1', dto), payments.create('u1', dto)]);
      const c = await payments.create('u1', dto);
      expect([b.id, c.id]).toEqual([a.id, a.id]);
      expect(await paid({ invoiceId: 'rp-inv' })).toEqual([40]);

      await expect(payments.create('u1', { ...dto, amount: 10 })).rejects.toThrow('already recorded');
      await payments.create('u1', { ...dto, requestId: randomUUID() });
      expect(await paid({ invoiceId: 'rp-inv' })).toEqual([40, 40]);
    }), 60_000);

  it('records an order payment split over two invoices once', () =>
    inStore(async () => {
      await prisma.salesOrder.create({
        data: { id: 'rp-so', number: 'RP-SO', clientId: 'rp-client', warehouseId: 'w1', status: 'CONFIRMED', subtotal: 100, total: 100, createdById: 'u1' },
      });
      await invoice('dep', 30, 'rp-so');
      await invoice('rest', 70, 'rp-so');
      const dto = { requestId: randomUUID(), method: 'CASH' as const, amount: 50 };
      await Promise.all([salesOrders.pay('u1', 'rp-so', dto), salesOrders.pay('u1', 'rp-so', dto)]);
      await salesOrders.pay('u1', 'rp-so', dto);
      expect((await paid({ invoice: { salesOrderId: 'rp-so' } })).sort()).toEqual([20, 30]);
    }), 60_000);

  it('records one part payment on a purchase order', () =>
    inStore(async () => {
      await prisma.purchaseOrder.create({
        data: { id: 'rp-po', number: 'RP-PO', supplierId: 'rp-supplier', warehouseId: 'w1', subtotal: 100, total: 100, createdById: 'u1' },
      });
      const dto = { requestId: randomUUID(), method: 'CASH', amount: 25 };
      await Promise.all([purchaseOrders.pay('u1', 'rp-po', dto), purchaseOrders.pay('u1', 'rp-po', dto)]);
      await purchaseOrders.pay('u1', 'rp-po', dto);
      expect(await paid({ purchaseOrderId: 'rp-po' })).toEqual([25]);
      const po = await prisma.purchaseOrder.findUnique({ where: { id: 'rp-po' } });
      expect(Number(po!.paidAmount)).toBe(25);
    }), 60_000);
});
