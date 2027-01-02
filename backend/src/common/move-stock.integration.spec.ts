/** Moving stock from one product to another: both counts change or neither does, and no cost moves. */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { AuditService } from './audit.service';
import { SettingsService } from '../settings/settings.service';
import { StockService } from '../inventory/stock.service';

const run = pgAvailable ? describe : describe.skip;

run('moving stock to another product', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let stock: StockService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE move_stock TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/move_stock`;
    prisma = new PrismaService();
    const audit = new AuditService(prisma);
    stock = new StockService(prisma, audit, new SettingsService(prisma, audit));

    await inStore(async () => {
      const product = (id: string, costPrice: number, quantity: number, more: Record<string, unknown> = {}) =>
        prisma.product.create({
          data: {
            id, sku: id, name: id, subCategoryId: 'sc1', costPrice, salePrice: 200, trackSerials: false, ...more,
            stockLevels: { create: { warehouseId: 'w1', quantity } },
          } as never,
        });
      await product('m645', 105.76, 131);
      await product('m650', 130, 8);
      await product('mservice', 0, 0, { isService: true });
      await product('s-a', 50, 3, { trackSerials: true });
      await product('s-b', 60, 0, { trackSerials: true });
      for (const serialNumber of ['MVSN001', 'MVSN002', 'MVSN003']) {
        await prisma.productUnit.create({ data: { productId: 's-a', serialNumber, warehouseId: 'w1' } });
      }
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const held = async (productId: string) =>
    Number((await prisma.stockLevel.findFirst({ where: { productId, warehouseId: 'w1' } }))?.quantity ?? 0);
  const cost = async (id: string) => Number((await prisma.product.findUnique({ where: { id } }))?.costPrice);
  const move = (fromProductId: string, toProductId: string, quantity: number, serialNumbers?: string[]) =>
    stock.moveToProduct('u1', { fromProductId, toProductId, warehouseId: 'w1', quantity, reason: 'Sold as 650W', serialNumbers });

  it('moves the count, keeps both costs, and shows in both histories', () =>
    inStore(async () => {
      await move('m645', 'm650', 11);
      expect([await held('m645'), await held('m650')]).toEqual([120, 19]);
      expect([await cost('m645'), await cost('m650')]).toEqual([105.76, 130]);

      const out = (await stock.movements({ productId: 'm645' })).items[0];
      const into = (await stock.movements({ productId: 'm650' })).items[0];
      expect([out.type, Number(out.quantity), out.otherProduct, out.reason]).toEqual(['OUT', 11, 'm650', 'Sold as 650W']);
      expect([into.type, Number(into.quantity), into.otherProduct]).toEqual(['IN', 11, 'm645']);

      await move('m650', 'm645', 11);
      expect([await held('m645'), await held('m650')]).toEqual([131, 8]);
    }));

  it('refuses more than there is, the same product and services, and changes nothing', () =>
    inStore(async () => {
      await expect(move('m650', 'm645', 9)).rejects.toThrow('Not enough stock');
      await expect(move('m650', 'm650', 1)).rejects.toThrow('different product');
      await expect(move('m650', 'mservice', 1)).rejects.toThrow('Services');
      await expect(move('m650', 's-a', 1)).rejects.toThrow('or neither');
      expect([await held('m645'), await held('m650')]).toEqual([131, 8]);
    }));

  it('survives moves both ways at once, and never takes more than is there', () =>
    inStore(async () => {
      await Promise.all([move('m645', 'm650', 5), move('m650', 'm645', 5), move('m645', 'm650', 2), move('m650', 'm645', 2)]);
      expect([await held('m645'), await held('m650')]).toEqual([131, 8]);
      const results = await Promise.allSettled([move('m650', 'm645', 6), move('m650', 'm645', 6)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await held('m650')).toBe(2);
    }));

  it('moves the chosen serial numbers, and asks for one per unit', () =>
    inStore(async () => {
      await expect(move('s-a', 's-b', 2, ['MVSN001'])).rejects.toThrow('one serial number for each');
      await expect(move('s-a', 's-b', 1, ['NOTTHERE'])).rejects.toThrow('not in stock');
      expect([await held('s-a'), await held('s-b')]).toEqual([3, 0]);

      await move('s-a', 's-b', 2, ['MVSN001', 'MVSN003']);
      expect([await held('s-a'), await held('s-b')]).toEqual([1, 2]);
      const units = await prisma.productUnit.findMany({ where: { productId: 's-b' }, include: { events: true }, orderBy: { serialNumber: 'asc' } });
      expect(units.map((u) => [u.serialNumber, u.status, u.events.length])).toEqual([
        ['MVSN001', 'IN_STOCK', 1],
        ['MVSN003', 'IN_STOCK', 1],
      ]);
    }));
});
