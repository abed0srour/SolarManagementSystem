/**
 * A cancelled order leaves the list either way: deleted when nothing came of
 * it, archived when it has records, which stay exactly as they were.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { AuditService } from './audit.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';

const run = pgAvailable ? describe : describe.skip;

run('removing a cancelled order', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let orders: SalesOrdersService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE archiving TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/archiving`;
    prisma = new PrismaService();
    orders = new SalesOrdersService(prisma, new AuditService(prisma), {} as never, {} as never, {} as never, {} as never);
    await inStore(() => prisma.client.create({ data: { id: 'ao-client', name: 'Archiving client' } }));
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const order = (id: string, status: 'PENDING' | 'CANCELLED' = 'CANCELLED') =>
    prisma.salesOrder.create({
      data: { id, number: id, clientId: 'ao-client', warehouseId: 'w1', status, subtotal: 10, total: 10, createdById: 'u1' },
    });
  const listed = async (archived?: 'true') => (await orders.findAll({ pageSize: 200, archived })).items.map((o) => o.id);

  it('archives one with records, keeps them, and can restore it', () =>
    inStore(async () => {
      await order('ao-used');
      await prisma.invoice.create({
        data: { id: 'ao-inv', number: 'ao-inv', clientId: 'ao-client', salesOrderId: 'ao-used', status: 'CANCELLED', subtotal: 10, total: 10, createdById: 'u1' },
      });
      await prisma.stockMovement.create({
        data: { productId: 'p1', warehouseId: 'w1', type: 'OUT', quantity: 1, refType: 'SalesOrder', refId: 'ao-used', userId: 'u1' },
      });

      await expect(orders.usage('ao-used')).resolves.toMatchObject({ used: true, archivable: true });
      await expect(orders.remove('u1', 'ao-used')).resolves.toMatchObject({ mode: 'ARCHIVED' });

      expect(await listed()).not.toContain('ao-used');
      expect(await listed('true')).toContain('ao-used');
      await expect(prisma.invoice.findUnique({ where: { id: 'ao-inv' } })).resolves.toMatchObject({ salesOrderId: 'ao-used', deletedAt: null });
      expect(await prisma.stockMovement.count({ where: { refId: 'ao-used' } })).toBe(1);

      await orders.restore('u1', 'ao-used');
      expect(await listed()).toContain('ao-used');
    }));

  it('deletes one that nothing came of', () =>
    inStore(async () => {
      await order('ao-typo');
      await expect(orders.remove('u1', 'ao-typo')).resolves.toMatchObject({ mode: 'PURGED' });
      expect(await prisma.salesOrder.findFirst({ where: { id: 'ao-typo' } })).toBeNull();
    }));

  it('refuses an order that is not cancelled', () =>
    inStore(async () => {
      await order('ao-live', 'PENDING');
      await expect(orders.usage('ao-live')).resolves.toMatchObject({ archivable: false, blockedReason: 'NOT_CANCELLED' });
      await expect(orders.remove('u1', 'ao-live')).rejects.toThrow('cancel it first');
      expect(await listed()).toContain('ao-live');
    }));
});
