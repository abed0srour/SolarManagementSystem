/**
 * A quotation becomes one order at a time, and a delivery only ever moves a
 * real quantity, no more in total than was ordered.
 */
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { AuditService } from './audit.service';
import { NumberingService } from './numbering.service';
import { QuotationsService } from '../quotations/quotations.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';
import { SalesOrdersController } from '../sales-orders/sales-orders.controller';

const run = pgAvailable ? describe : describe.skip;

/** Runs a body through the same validation the server applies to the request. */
const validate = (method: 'deliver' | 'create', index: number, body: unknown) =>
  new ValidationPipe({ whitelist: true, transform: true, transformOptions: { enableImplicitConversion: true } }).transform(body, {
    type: 'body',
    metatype: Reflect.getMetadata('design:paramtypes', SalesOrdersController.prototype, method)[index],
  });

describe('the delivery and order requests', () => {
  it.each([-1, 0, 1.5])('refuses a delivery quantity of %p', async (quantity) => {
    await expect(validate('deliver', 2, { deliveries: [{ itemId: 'a', quantity }] })).rejects.toThrow();
  });

  it('refuses a delivery of nothing', async () => {
    await expect(validate('deliver', 2, { deliveries: [] })).rejects.toThrow();
  });

  it('takes no quotation link from a new order', async () => {
    const dto = await validate('create', 1, { clientId: 'c', warehouseId: 'w', quotationId: 'q', items: [] });
    expect(dto).not.toHaveProperty('quotationId');
  });
});

run('quotations and deliveries', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let quotations: QuotationsService;
  let orders: SalesOrdersService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE quotes TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/quotes`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    const numbering = new NumberingService(prisma);
    quotations = new QuotationsService(prisma, audit, numbering);
    // Editing an order takes the invoice lock; these orders have no invoice yet.
    orders = new SalesOrdersService(prisma, audit, numbering, {} as never, { lockOrder: async () => {} } as never, {} as never);
    await inStore(() => prisma.client.create({ data: { id: 'qd-client', name: 'Quoted client' } }));
    await inStore(() => prisma.numberSequence.create({ data: { entity: 'SALES_ORDER', prefix: 'SO', padding: 5 } }));
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const quotation = (id: string, data: Record<string, unknown> = {}) =>
    prisma.quotation.create({
      data: {
        id,
        number: id,
        clientId: 'qd-client',
        status: 'SENT',
        subtotal: 100,
        total: 100,
        createdById: 'u1',
        items: { create: [{ productId: 'p1', description: 'Panel', quantity: 10, unitPrice: 10, lineTotal: 100 }] },
        ...data,
      },
    });
  const listed = async (id: string) => (await quotations.findAll({ pageSize: 200 })).items.find((q) => q.id === id)!.salesOrders;
  const convert = (id: string) => quotations.convertToOrder('u1', id, 'w1');

  it('converts into one order with a pickup code, again only once that order is cancelled', () =>
    inStore(async () => {
      await quotation('qd-1');
      expect(await listed('qd-1')).toEqual([]);
      const order = await convert('qd-1');
      expect(order.pickupCode).toMatch(/^[2-9A-Z]{8}$/);
      expect(await listed('qd-1')).toEqual([{ id: order.id, number: order.number, status: 'PENDING' }]);
      await expect(convert('qd-1')).rejects.toThrow('already order');

      await prisma.salesOrder.update({ where: { id: order.id }, data: { status: 'CANCELLED' } });
      expect(await listed('qd-1')).toEqual([]);
      await expect(convert('qd-1')).resolves.toMatchObject({ status: 'PENDING' });
    }));

  it('does not convert an archived, cancelled or expired quotation', () =>
    inStore(async () => {
      await quotation('qd-archived', { deletedAt: new Date() });
      await quotation('qd-cancelled', { status: 'CANCELLED' });
      await quotation('qd-expired', { status: 'EXPIRED' });
      for (const id of ['qd-archived', 'qd-cancelled', 'qd-expired']) await expect(convert(id)).rejects.toThrow();
      expect(await prisma.salesOrder.count({ where: { quotationId: { in: ['qd-archived', 'qd-cancelled', 'qd-expired'] } } })).toBe(0);
    }));

  it('removes a discount, notes and date that were emptied, and keeps what an edit leaves out', () =>
    inStore(async () => {
      const items = [{ productId: 'p1', quantity: 10, unitPrice: 10 }];
      const discounted = { discountType: 'FIXED', discountValue: 20, total: 80, notes: 'old', validUntil: new Date() };
      const emptied = { discountType: null, notes: null, items };

      await quotation('qd-3', discounted);
      const kept = await quotations.update('u1', 'qd-3', { items } as any, 'ADMIN');
      expect([kept.discountType, Number(kept.total), kept.notes]).toEqual(['FIXED', 80, 'old']);
      const quoted = await quotations.update('u1', 'qd-3', { ...emptied, validUntil: null } as any, 'ADMIN');
      expect([quoted.discountType, Number(quoted.discountValue), Number(quoted.total)]).toEqual([null, 0, 100]);
      expect([quoted.notes, quoted.validUntil]).toEqual([null, null]);

      await quotation('qd-4', discounted);
      const order = await convert('qd-4');
      const edited = await orders.update('u1', order.id, emptied as any, 'ADMIN');
      expect([edited.discountType, Number(edited.discountValue), Number(edited.total), edited.notes]).toEqual([null, 0, 100, null]);
    }));

  it('delivers no more than was ordered, however the lines are sent', () =>
    inStore(async () => {
      await quotation('qd-2');
      const order = await convert('qd-2');
      await prisma.salesOrder.update({ where: { id: order.id }, data: { status: 'CONFIRMED' } });
      const itemId = order.items[0].id;
      const line = (quantity: number) => ({ itemId, quantity });
      const state = async () => {
        const so = await prisma.salesOrder.findUnique({ where: { id: order.id }, include: { items: true } });
        return [so!.status, so!.items[0].deliveredQty];
      };

      for (const bad of [[], [line(-1)], [line(0)], [line(6), line(6)], [line(12), line(-2)]])
        await expect(orders.deliver('u1', order.id, bad)).rejects.toThrow();
      expect(await state()).toEqual(['CONFIRMED', 0]);

      await orders.deliver('u1', order.id, [line(3), line(3)]);
      expect(await state()).toEqual(['PARTIALLY_DELIVERED', 6]);
      await orders.deliver('u1', order.id, [line(4)]);
      expect(await state()).toEqual(['DELIVERED', 10]);
    }));
});
