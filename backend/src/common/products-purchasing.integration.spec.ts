/**
 * What can be archived, and what a purchase order and its return may say.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { AuditService } from './audit.service';
import { NumberingService } from './numbering.service';
import { ClientsService } from '../clients/clients.service';
import { ProductsService } from '../products/products.service';
import { SettingsService } from '../settings/settings.service';
import { StockService } from '../inventory/stock.service';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';
import { PurchaseReturnsService } from '../purchase-returns/purchase-returns.service';

const run = pgAvailable ? describe : describe.skip;

run('archiving and purchasing', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let clients: ClientsService;
  let products: ProductsService;
  let orders: PurchaseOrdersService;
  let returns: PurchaseReturnsService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE purchasing TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/purchasing`;
    prisma = new PrismaService();
    const audit = new AuditService(prisma);
    const numbering = new NumberingService(prisma);
    const stock = new StockService(prisma, audit, new SettingsService(prisma, audit));
    clients = new ClientsService(prisma, audit, {} as never);
    products = new ProductsService(prisma, audit);
    orders = new PurchaseOrdersService(prisma, audit, numbering, stock);
    returns = new PurchaseReturnsService(prisma, audit, numbering, stock);

    await inStore(async () => {
      for (const entity of ['PURCHASE_ORDER', 'SUPPLIER_RETURN', 'PAYMENT'] as const) {
        await prisma.numberSequence.upsert({
          where: { tenantId_entity: { tenantId: TENANT, entity } },
          create: { entity, prefix: entity.slice(0, 3), nextNumber: 1 },
          update: {},
        });
      }
      await prisma.product.create({
        data: { id: 'a-cable', sku: 'A-CABLE', name: 'Cable', subCategoryId: 'sc1', costPrice: 10, salePrice: 20, trackSerials: false },
      });
      await prisma.client.create({ data: { id: 'a-client', name: 'Owing client' } });
      await prisma.invoice.create({
        data: { id: 'a-inv', number: 'A-1', clientId: 'a-client', subtotal: 50, total: 50, createdById: 'u1' },
      });
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const line = { productId: 'a-cable', quantity: 4, unitCost: 10 };

  it('takes one line per product, in USD', () =>
    inStore(async () => {
      const base = { supplierId: 's1', warehouseId: 'w1' };
      await expect(orders.create('u1', { ...base, items: [line, line] })).rejects.toThrow('only appear once');
      await expect(orders.create('u1', { ...base, items: [line], currency: 'EUR' })).rejects.toThrow('USD only');
    }), 60_000);

  it('returns at cost at most, as a credit note while the order is unpaid', () =>
    inStore(async () => {
      const po = await orders.create('u1', { supplierId: 's1', warehouseId: 'w1', status: 'SENT', items: [line] });
      await orders.receive('u1', po.id, { lines: [{ productId: 'a-cable', quantity: 4 }] });
      const back = (unitCost?: number) => ({ purchaseOrderId: po.id, items: [{ productId: 'a-cable', quantity: 1, unitCost }] });
      await expect(returns.create('u1', back(11))).rejects.toThrow('cannot be returned for more');
      const made = await returns.create('u1', back());
      expect(made.refundMethod).toBe('CREDIT_NOTE');
    }), 60_000);

  it('archives a used product only once its stock is gone', () =>
    inStore(async () => {
      await expect(products.remove('u1', 'a-cable')).rejects.toThrow('still has stock');
      await prisma.stockLevel.updateMany({ where: { productId: 'a-cable' }, data: { quantity: 0 } });
      expect(await products.remove('u1', 'a-cable')).toMatchObject({ mode: 'ARCHIVED' });
      expect((await prisma.product.findUnique({ where: { id: 'a-cable' } }))!.deletedAt).not.toBeNull();
    }), 60_000);

  it('keeps a client who owes money', () =>
    inStore(async () => {
      expect(await clients.usage('a-client')).toMatchObject({ blockedReason: 'HAS_DEBT' });
      await expect(clients.remove('u1', 'a-client')).rejects.toThrow('still owes money');
      await prisma.invoice.update({ where: { id: 'a-inv' }, data: { paidAmount: 50, status: 'PAID' } });
      expect(await clients.remove('u1', 'a-client')).toMatchObject({ mode: 'ARCHIVED' });
    }), 60_000);
});
