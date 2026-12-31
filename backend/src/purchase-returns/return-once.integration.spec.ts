/**
 * One press of the button sends goods back once, and two returns at once cannot
 * send back more than was received.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from '../common/tenant-context';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { StockService } from '../inventory/stock.service';
import { PurchaseReturnsService } from './purchase-returns.service';

const run = pgAvailable ? describe : describe.skip;

run('sending goods back once', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let stock: StockService;
  let returns: PurchaseReturnsService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE sendback TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/sendback`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    stock = new StockService(prisma, audit, {} as never);
    returns = new PurchaseReturnsService(prisma, audit, new NumberingService(prisma), stock);

    await inStore(async () => {
      for (const entity of ['SUPPLIER_RETURN', 'PAYMENT']) {
        await prisma.numberSequence.upsert({
          where: { tenantId_entity: { tenantId: TENANT, entity } },
          create: { entity, prefix: entity.slice(0, 3), nextNumber: 1 },
          update: {},
        });
      }
      await prisma.supplier.create({ data: { id: 'ro-supplier', name: 'Cable maker' } });
      const { subCategoryId } = (await prisma.product.findUnique({ where: { id: 'p1' } }))!;
      await prisma.product.create({
        data: { id: 'ro-product', sku: 'RO-1', name: 'Cable', subCategoryId, costPrice: 10, salePrice: 50, trackSerials: false },
      });
      await prisma.$transaction((tx) =>
        stock.adjustStock(tx, { productId: 'ro-product', warehouseId: 'w1', delta: 100, type: 'IN', userId: 'u1' }),
      );
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  /** Two units received and paid for at 10 each. */
  const bought = (id: string) =>
    prisma.purchaseOrder.create({
      data: {
        id, number: id, supplierId: 'ro-supplier', warehouseId: 'w1', status: 'RECEIVED', total: 20, paidAmount: 20, createdById: 'u1',
        items: { create: [{ productId: 'ro-product', quantity: 2, receivedQty: 2, unitCost: 10, lineTotal: 20 }] },
      },
    });
  const send = (purchaseOrderId: string, quantity: number, requestId?: string) =>
    returns.create('u1', { requestId, purchaseOrderId, items: [{ productId: 'ro-product', quantity }] });
  const paidBack = async (purchaseOrderId: string) =>
    Number((await prisma.payment.aggregate({ where: { purchaseOrderId, direction: 'INCOMING' }, _sum: { amount: true } }))._sum.amount);

  it('records a repeated request once', () =>
    inStore(async () => {
      await bought('ro-repeat');
      const requestId = '7c1f4a20-5b7e-4d0a-8f7e-9a2d3c4b5e61';
      const first = await send('ro-repeat', 1, requestId);
      const again = await send('ro-repeat', 1, requestId);
      expect(again.id).toBe(first.id);
      expect(await prisma.supplierReturn.count({ where: { purchaseOrderId: 'ro-repeat' } })).toBe(1);
      expect(await paidBack('ro-repeat')).toBe(10);
      await expect(send('ro-repeat', 2, requestId)).rejects.toThrow('different return');
    }), 60_000);

  it('refuses the second of two returns that together send back too much', () =>
    inStore(async () => {
      await bought('ro-both');
      const both = await Promise.allSettled([send('ro-both', 2), send('ro-both', 2)]);
      expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((await prisma.purchaseOrderItem.findFirst({ where: { purchaseOrderId: 'ro-both' } }))!.returnedQty).toBe(2);
      expect(await paidBack('ro-both')).toBe(20);
    }), 60_000);
});
