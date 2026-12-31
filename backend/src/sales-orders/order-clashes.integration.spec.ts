/**
 * Two people on one order: an edit and a confirm, or two edits, must not leave
 * the stock and the order saying different things, or lose what was saved first.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from '../common/tenant-context';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { StockService } from '../inventory/stock.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from '../payments/payments.service';
import { SalesOrdersService } from './sales-orders.service';

const run = pgAvailable ? describe : describe.skip;

run('two people on one order', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let stock: StockService;
  let orders: SalesOrdersService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE clashing TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/clashing`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    const numbering = new NumberingService(prisma);
    stock = new StockService(prisma, audit, {} as never);
    const invoices = new InvoicesService(prisma, audit, numbering);
    const payments = new PaymentsService(prisma, audit, numbering, invoices);
    orders = new SalesOrdersService(prisma, audit, numbering, stock, invoices, payments);

    await inStore(async () => {
      await prisma.numberSequence.upsert({
        where: { tenantId_entity: { tenantId: TENANT, entity: 'INVOICE' } },
        create: { entity: 'INVOICE', prefix: 'INV', nextNumber: 1 },
        update: {},
      });
      await prisma.client.create({ data: { id: 'oc-client', name: 'Clashing client', creditLimit: 1_000_000 } });
      const { subCategoryId } = (await prisma.product.findUnique({ where: { id: 'p1' } }))!;
      await prisma.product.create({
        data: { id: 'oc-product', sku: 'OC-1', name: 'Cable', subCategoryId, costPrice: 10, salePrice: 50, trackSerials: false },
      });
      await prisma.$transaction((tx) =>
        stock.adjustStock(tx, { productId: 'oc-product', warehouseId: 'w1', delta: 100, type: 'IN', userId: 'u1' }),
      );
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const onShelf = async () =>
    Number((await prisma.stockLevel.findFirst({ where: { productId: 'oc-product', warehouseId: 'w1' } }))!.quantity);

  const open = async (id: string) => {
    await prisma.salesOrder.create({
      data: { id, number: id, clientId: 'oc-client', warehouseId: 'w1', subtotal: 100, total: 100, createdById: 'u1' },
    });
    await prisma.salesOrderItem.create({ data: { salesOrderId: id, productId: 'oc-product', quantity: 2, unitPrice: 50, lineTotal: 100 } });
  };
  const edit = (id: string, quantity: number, version?: string) =>
    orders.update('u1', id, { version, items: [{ productId: 'oc-product', quantity, unitPrice: 50 }] } as never, 'ADMIN');
  const ordered = async (id: string) =>
    Number((await prisma.salesOrderItem.findFirst({ where: { salesOrderId: id } }))!.quantity);

  it('does not confirm an order that was edited while it was being confirmed', () =>
    inStore(async () => {
      await open('oc-race');
      const before = await onShelf();
      // The edit lands after confirm has read the order and before it moves stock.
      const aggregate = prisma.invoice.aggregate.bind(prisma.invoice);
      const spy = jest.spyOn(prisma.invoice, 'aggregate').mockImplementationOnce((async (args: never) => {
        await edit('oc-race', 5);
        return aggregate(args);
      }) as never);
      await expect(orders.confirm('u1', 'oc-race')).rejects.toThrow('changed by someone else');
      spy.mockRestore();
      expect(await onShelf()).toBe(before);

      await orders.confirm('u1', 'oc-race');
      expect(before - (await onShelf())).toBe(await ordered('oc-race'));
    }), 60_000);

  it('does not let the second of two saves wipe the first', () =>
    inStore(async () => {
      await open('oc-twice');
      const { version } = await orders.findOne('oc-twice');
      await edit('oc-twice', 3, version);
      await expect(edit('oc-twice', 7, version)).rejects.toThrow('changed by someone else');
      expect(await ordered('oc-twice')).toBe(3);

      await edit('oc-twice', 7, (await orders.findOne('oc-twice')).version);
      expect(await ordered('oc-twice')).toBe(7);
    }), 60_000);
});
