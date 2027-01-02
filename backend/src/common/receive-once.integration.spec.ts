/**
 * Goods on a purchase order are taken into stock once: a repeated receipt adds
 * nothing, and no edit, cancel or status change can reopen a received order.
 */
import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { AuditService } from './audit.service';
import { NumberingService } from './numbering.service';
import { StockService } from '../inventory/stock.service';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';
import type { UpdatePurchaseOrderDto } from '../purchase-orders/purchase-orders.controller';

const run = pgAvailable ? describe : describe.skip;

run('receiving a purchase order', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let orders: PurchaseOrdersService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE receiving TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/receiving`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    const stock = new StockService(prisma, audit, {} as never);
    orders = new PurchaseOrdersService(prisma, audit, new NumberingService(prisma), stock);
    await inStore(() => prisma.supplier.create({ data: { id: 'ro-supplier', name: 'Receiving supplier' } }));
    // These deliveries are counted, not scanned.
    await inStore(() => prisma.product.update({ where: { id: 'p1' }, data: { trackSerials: false } }));
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const order = (id: string) =>
    prisma.purchaseOrder.create({
      data: {
        id,
        number: id,
        supplierId: 'ro-supplier',
        warehouseId: 'w1',
        status: 'SENT',
        subtotal: 100,
        total: 100,
        createdById: 'u1',
        items: { create: [{ productId: 'p1', quantity: 10, unitCost: 10, lineTotal: 100 }] },
      },
    });
  const state = async (id: string) => {
    const po = await prisma.purchaseOrder.findUnique({ where: { id }, include: { items: true, goodsReceipts: true } });
    const moves = await prisma.stockMovement.findMany({ where: { refId: id } });
    return {
      status: po!.status,
      received: po!.items.reduce((s, i) => s + i.receivedQty, 0),
      receipts: po!.goodsReceipts.length,
      intoStock: moves.reduce((s, m) => s + Number(m.quantity), 0),
    };
  };
  const delivery = (quantity: number) => ({ requestId: randomUUID(), lines: [{ productId: 'p1', quantity }] });
  const edit = { items: [{ productId: 'p1', quantity: 10, unitCost: 10 }] } as UpdatePurchaseOrderDto;

  it('takes a delivery once, sent again or at the same moment', () =>
    inStore(async () => {
      await order('ro-1');
      const dto = delivery(4);
      await Promise.all([orders.receive('u1', 'ro-1', dto), orders.receive('u1', 'ro-1', dto)]);
      await expect(orders.receive('u1', 'ro-1', dto)).resolves.toMatchObject({ alreadyReceived: true });
      expect(await state('ro-1')).toEqual({ status: 'PARTIALLY_RECEIVED', received: 4, receipts: 1, intoStock: 4 });

      await expect(orders.receive('u1', 'ro-1', { ...dto, lines: [{ productId: 'p1', quantity: 1 }] })).rejects.toThrow(
        'already recorded',
      );
      await orders.receive('u1', 'ro-1', delivery(6));
      expect(await state('ro-1')).toEqual({ status: 'RECEIVED', received: 10, receipts: 2, intoStock: 10 });
    }), 60_000);

  it('does not reopen an order that has goods on it', () =>
    inStore(async () => {
      await order('ro-2');
      await orders.receive('u1', 'ro-2', delivery(10));
      await expect(orders.setStatus('u1', 'ro-2', 'DRAFT')).rejects.toThrow('already been received');
      await expect(orders.update('u1', 'ro-2', edit)).rejects.toThrow('Only draft/sent');
      await expect(orders.cancel('u1', 'ro-2')).rejects.toThrow('received goods');

      await orders.setStatus('u1', 'ro-2', 'CLOSED');
      await expect(orders.setStatus('u1', 'ro-2', 'SENT')).rejects.toThrow('closed');
      await expect(orders.cancel('u1', 'ro-2')).rejects.toThrow('closed');
      await expect(orders.receive('u1', 'ro-2', delivery(1))).rejects.toThrow('CLOSED');
    }), 60_000);

  it('refuses what was not ordered, and a serial-tracked product without its serials', () =>
    inStore(async () => {
      await order('ro-6');
      await expect(orders.receive('u1', 'ro-6', { lines: [{ productId: 'nothing', quantity: 1 }] })).rejects.toThrow('not on the purchase order');
      await prisma.product.update({ where: { id: 'p1' }, data: { trackSerials: true } });
      await expect(orders.receive('u1', 'ro-6', delivery(2))).rejects.toThrow('serial numbers');
      await prisma.product.update({ where: { id: 'p1' }, data: { trackSerials: false } });
      expect(await state('ro-6')).toMatchObject({ received: 0, intoStock: 0, receipts: 0 });
    }), 60_000);

  it('filters orders by what is really owed', () =>
    inStore(async () => {
      await order('ro-7');
      await order('ro-8');
      await prisma.purchaseOrder.update({ where: { id: 'ro-7' }, data: { returnedAmount: 100 } });
      const ids = async (paymentStatus: string) => (await orders.findAll({ paymentStatus, search: 'ro-' })).items.map((o) => o.id);
      expect(await ids('PAID')).toContain('ro-7');
      expect(await ids('UNPAID')).toContain('ro-8');
      expect(await ids('UNPAID')).not.toContain('ro-7');
    }), 60_000);

  it('moves between draft and sent, and can be edited, while nothing has arrived', () =>
    inStore(async () => {
      await order('ro-3');
      await orders.setStatus('u1', 'ro-3', 'DRAFT');
      await orders.update('u1', 'ro-3', edit);
      await orders.setStatus('u1', 'ro-3', 'SENT');
      await orders.cancel('u1', 'ro-3');
      await expect(orders.setStatus('u1', 'ro-3', 'DRAFT')).rejects.toThrow('cancelled');
    }), 60_000);

  it('never loses a delivery that arrives while the order is edited or cancelled', () =>
    inStore(async () => {
      for (const [id, other] of [
        ['ro-4', () => orders.update('u1', 'ro-4', edit)],
        ['ro-5', () => orders.cancel('u1', 'ro-5')],
      ] as const) {
        await order(id);
        const [received] = await Promise.allSettled([orders.receive('u1', id, delivery(3)), other()]);
        const after = await state(id);
        // Either the goods are on the order and in stock, or neither.
        expect(after.intoStock).toBe(after.received);
        expect(after.received).toBe(received.status === 'fulfilled' ? 3 : 0);
        if (after.received) expect(after.status).toBe('PARTIALLY_RECEIVED');
      }
    }), 60_000);
});
