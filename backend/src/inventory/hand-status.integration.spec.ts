/**
 * Changing a serial by hand may not invent or lose stock: a sold unit is only
 * freed by a refund, and the count follows a unit on and off the shelf.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from '../common/tenant-context';
import { AuditService } from '../common/audit.service';
import { ProductHistoryService } from '../product-history/product-history.service';
import { StockService } from './stock.service';

const run = pgAvailable ? describe : describe.skip;

run('changing a serial by hand', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let stock: StockService;
  let history: ProductHistoryService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE handstatus TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/handstatus`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    stock = new StockService(prisma, audit, {} as never);
    history = new ProductHistoryService(prisma, audit, stock);

    await inStore(async () => {
      await prisma.warehouse.create({ data: { id: 'hs-second', name: 'Second' } });
      const { subCategoryId } = (await prisma.product.findUnique({ where: { id: 'p1' } }))!;
      await prisma.product.create({
        data: { id: 'hs-product', sku: 'HS-1', name: 'Inverter', subCategoryId, costPrice: 10, salePrice: 50, trackSerials: true },
      });
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const onShelf = async (warehouseId = 'w1') =>
    Number((await prisma.stockLevel.findFirst({ where: { productId: 'hs-product', warehouseId } }))?.quantity ?? 0);

  /** A unit on the shelf, counted, unless it is given another status. */
  const unit = async (id: string, status: 'IN_STOCK' | 'SOLD' | 'RETURNED_TO_SUPPLIER' = 'IN_STOCK') => {
    await prisma.productUnit.create({ data: { id, serialNumber: id, productId: 'hs-product', warehouseId: 'w1', status } });
    if (status === 'IN_STOCK') {
      await prisma.$transaction((tx) =>
        stock.adjustStock(tx, { productId: 'hs-product', warehouseId: 'w1', delta: 1, type: 'IN', userId: 'u1' }),
      );
    }
  };

  it('refuses to move a unit into or out of a sale or a supplier return', () =>
    inStore(async () => {
      await unit('hs-sold', 'SOLD');
      await unit('hs-back', 'RETURNED_TO_SUPPLIER');
      await unit('hs-free');
      for (const change of [history.setStatus.bind(history), stock.updateUnit.bind(stock)]) {
        await expect(change('u1', 'hs-sold', { status: 'IN_STOCK' })).rejects.toThrow('sale or a refund');
        await expect(change('u1', 'hs-free', { status: 'SOLD' })).rejects.toThrow('sale or a refund');
        await expect(change('u1', 'hs-back', { status: 'IN_STOCK' })).rejects.toThrow('supplier return');
        await expect(change('u1', 'hs-free', { status: 'RETURNED_TO_SUPPLIER' })).rejects.toThrow('supplier return');
      }
    }), 60_000);

  it('keeps the stock count in step with the shelf', () =>
    inStore(async () => {
      await unit('hs-broken');
      const before = await onShelf();
      await history.setStatus('u1', 'hs-broken', { status: 'DAMAGED' });
      expect(await onShelf()).toBe(before - 1);
      await stock.updateUnit('u1', 'hs-broken', { status: 'RESERVED' });
      expect(await onShelf()).toBe(before - 1);
      await stock.updateUnit('u1', 'hs-broken', { status: 'IN_STOCK' });
      expect(await onShelf()).toBe(before);

      await stock.updateUnit('u1', 'hs-broken', { warehouseId: 'hs-second' });
      expect([await onShelf(), await onShelf('hs-second')]).toEqual([before - 1, 1]);
    }), 60_000);

  it('counts a unit once when two changes arrive together', () =>
    inStore(async () => {
      await unit('hs-double');
      const before = await onShelf();
      await Promise.allSettled([
        history.setStatus('u1', 'hs-double', { status: 'DAMAGED' }),
        history.setStatus('u1', 'hs-double', { status: 'DAMAGED' }),
      ]);
      expect(await onShelf()).toBe(before - 1);
    }), 60_000);
});
