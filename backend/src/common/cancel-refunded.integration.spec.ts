/**
 * Cancelling an order that has refunds: a refund that is only waiting gives
 * nothing back, and what a completed one took back is not restored again.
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
import { RefundsService } from '../refunds/refunds.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';

const run = pgAvailable ? describe : describe.skip;

run('cancelling an order with refunds', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let stock: StockService;
  let salesOrders: SalesOrdersService;
  let refunds: RefundsService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE cancelling TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/cancelling`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    const numbering = new NumberingService(prisma);
    stock = new StockService(prisma, audit, {} as never);
    const invoices = new InvoicesService(prisma, audit, numbering);
    const payments = new PaymentsService(prisma, audit, numbering, invoices);
    salesOrders = new SalesOrdersService(prisma, audit, numbering, stock, invoices, payments);
    refunds = new RefundsService(prisma, audit, numbering, stock, salesOrders);

    await inStore(async () => {
      for (const entity of ['INVOICE', 'REFUND']) {
        await prisma.numberSequence.upsert({
          where: { tenantId_entity: { tenantId: TENANT, entity } },
          create: { entity, prefix: entity.slice(0, 3), nextNumber: 1 },
          update: {},
        });
      }
      await prisma.client.create({ data: { id: 'cr-client', name: 'Cancelling client' } });
      const { subCategoryId } = (await prisma.product.findUnique({ where: { id: 'p1' } }))!;
      await prisma.product.create({
        data: { id: 'cr-product', sku: 'CR-1', name: 'Cable', subCategoryId, costPrice: 10, salePrice: 50, trackSerials: false },
      });
      await prisma.$transaction((tx) =>
        stock.adjustStock(tx, { productId: 'cr-product', warehouseId: 'w1', delta: 100, type: 'IN', userId: 'u1' }),
      );
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const onShelf = async () =>
    Number((await prisma.stockLevel.findFirst({ where: { productId: 'cr-product', warehouseId: 'w1' } }))!.quantity);

  /** A confirmed, unpaid order for two of the product at 50, or two bundles of three of the product at 50. */
  const sell = async (id: string, bundle = false) => {
    await prisma.salesOrder.create({
      data: { id, number: id, clientId: 'cr-client', warehouseId: 'w1', subtotal: 100, total: 100, createdById: 'u1' },
    });
    const line = { salesOrderId: id, quantity: 2, unitPrice: 50, lineTotal: 100 };
    if (bundle) {
      await prisma.salesOrderItem.create({ data: { ...line, id: `${id}-kit`, description: 'Kit', isComposite: true } });
      await prisma.salesOrderItem.create({
        data: { salesOrderId: id, parentItemId: `${id}-kit`, productId: 'cr-product', quantity: 3, unitPrice: 0, lineTotal: 0 },
      });
    } else {
      await prisma.salesOrderItem.create({ data: { ...line, productId: 'cr-product' } });
    }
    await salesOrders.confirm('u1', id);
    return (await prisma.invoice.findFirst({ where: { salesOrderId: id } }))!.id;
  };

  const raise = (invoiceId: string, item: object = {}) =>
    refunds.create('u1', { invoiceId, items: [{ productId: 'cr-product', quantity: 1, unitPrice: 50, ...item }] });
  const finish = async (id: string) => {
    await refunds.approve('u1', id);
    await refunds.complete('u1', id, 'w1');
  };

  it('holds the order while a refund is waiting, and counts it only once completed', () =>
    inStore(async () => {
      const before = await onShelf();
      const invoiceId = await sell('cr-waiting');
      const refund = await raise(invoiceId, { quantity: 2 });

      await expect(salesOrders.findOne('cr-waiting')).resolves.toMatchObject({
        refundedTotal: 0,
        fullyRefunded: false,
        outstanding: 100,
        cancellable: false,
        cancelBlockedReason: 'REFUND_WAITING',
      });
      await expect(salesOrders.cancel('u1', 'cr-waiting')).rejects.toThrow('refund waiting');

      await refunds.reject('u1', refund.id);
      await salesOrders.cancel('u1', 'cr-waiting');
      expect(await onShelf()).toBe(before);
    }), 60_000);

  it('lists as partly paid only what still owes money after returns', () =>
    inStore(async () => {
      const paid = async (invoiceId: string, paidAmount: number) =>
        prisma.invoice.update({ where: { id: invoiceId }, data: { paidAmount, status: 'PARTIALLY_PAID' } });
      const settled = await sell('cr-settled');
      await paid(settled, 50);
      await finish((await raise(settled)).id);
      await paid(await sell('cr-owing'), 30);

      const { items, total } = await salesOrders.findAll({ paymentStatus: 'PARTIALLY_PAID' });
      expect(items.map((o) => o.id)).toEqual(['cr-owing']);
      expect(total).toBe(1);
    }), 60_000);

  it('does not put back again what a part refund returned', () =>
    inStore(async () => {
      const before = await onShelf();
      const invoiceId = await sell('cr-part');
      await finish((await raise(invoiceId)).id);
      expect(await onShelf()).toBe(before - 1);
      await salesOrders.cancel('u1', 'cr-part');
      expect(await onShelf()).toBe(before);
    }), 60_000);

  it('does not put a damaged return back on the shelf', () =>
    inStore(async () => {
      const before = await onShelf();
      const invoiceId = await sell('cr-damaged');
      await finish((await raise(invoiceId, { condition: 'DAMAGED' })).id);
      await salesOrders.cancel('u1', 'cr-damaged');
      expect(await onShelf()).toBe(before - 1);
    }), 60_000);

  it('allows for the parts of a returned bundle', () =>
    inStore(async () => {
      const before = await onShelf();
      const invoiceId = await sell('cr-bundle', true);
      expect(await onShelf()).toBe(before - 6);
      await finish((await raise(invoiceId, { productId: undefined, description: 'Kit' })).id);
      expect(await onShelf()).toBe(before - 3);
      await salesOrders.cancel('u1', 'cr-bundle');
      expect(await onShelf()).toBe(before);
    }), 60_000);

  it('closes a fully refunded order without moving stock twice', () =>
    inStore(async () => {
      const before = await onShelf();
      const invoiceId = await sell('cr-full');
      await finish((await raise(invoiceId, { quantity: 2 })).id);
      await expect(salesOrders.findOne('cr-full')).resolves.toMatchObject({ status: 'CANCELLED' });
      expect(await onShelf()).toBe(before);
    }), 60_000);

  /** A confirmed order with one line, discounted on the line or on the whole order. */
  const sellAt = async (id: string, quantity: number, discount: { line?: number; order?: number; shipping?: number }) => {
    const lineTotal = quantity * 50 - (discount.line ?? 0);
    const shipping = discount.shipping ?? 0;
    const total = lineTotal * (1 - (discount.order ?? 0) / 100) + shipping;
    await prisma.salesOrder.create({
      data: {
        id, number: id, clientId: 'cr-client', warehouseId: 'w1', subtotal: lineTotal, total, createdById: 'u1', shippingFee: shipping,
        ...(discount.order ? { discountType: 'PERCENT', discountValue: discount.order } : {}),
      },
    });
    await prisma.salesOrderItem.create({
      data: {
        salesOrderId: id, productId: 'cr-product', quantity, unitPrice: 50, lineTotal,
        ...(discount.line ? { discountType: 'FIXED', discountValue: discount.line } : {}),
      },
    });
    await salesOrders.confirm('u1', id);
    return (await prisma.invoice.findFirst({ where: { salesOrderId: id } }))!.id;
  };

  it('gives back what was paid for an item after an order discount, not its list price', () =>
    inStore(async () => {
      const invoiceId = await sellAt('cr-order-off', 2, { order: 10, shipping: 7 });
      await expect(raise(invoiceId)).rejects.toThrow('exceeds the invoiced price (45)');
      expect(Number((await raise(invoiceId, { unitPrice: 45 })).totalAmount)).toBe(45);
      expect(Number((await raise(invoiceId, { unitPrice: 45 })).totalAmount)).toBe(45);
    }), 60_000);

  it('gives back exactly the discounted line, to the cent, when returned piece by piece', () =>
    inStore(async () => {
      const invoiceId = await sellAt('cr-cents', 3, { line: 50 });
      const amounts: number[] = [];
      for (let i = 0; i < 3; i++) amounts.push(Number((await raise(invoiceId, { unitPrice: 33.33 })).totalAmount));
      expect(amounts).toEqual([33.33, 33.33, 33.34]);
    }), 60_000);

  it('records a repeated request once, and refuses two at once that return too much', () =>
    inStore(async () => {
      const invoiceId = await sellAt('cr-twice', 2, {});
      const ask = (quantity: number, requestId?: string) =>
        refunds.create('u1', { invoiceId, requestId, items: [{ productId: 'cr-product', quantity, unitPrice: 50 }] });
      const requestId = '3b9d5f0e-1c7a-4a53-9a5e-2f1f0c6a9d11';
      const [first, again] = [await ask(1, requestId), await ask(1, requestId)];
      expect(again.id).toBe(first.id);
      expect(await prisma.refund.count({ where: { invoiceId } })).toBe(1);

      const both = await Promise.allSettled([ask(1), ask(1)]);
      expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await prisma.refund.count({ where: { invoiceId } })).toBe(2);
    }), 60_000);

  it('will not complete a refund once the order is cancelled', () =>
    inStore(async () => {
      const invoiceId = await sell('cr-late');
      const refund = await raise(invoiceId);
      await refunds.approve('u1', refund.id);
      // As if the cancel had slipped in between.
      await prisma.salesOrder.update({ where: { id: 'cr-late' }, data: { status: 'CANCELLED' } });
      const before = await onShelf();
      await expect(refunds.complete('u1', refund.id, 'w1')).rejects.toThrow('is cancelled');
      expect(await onShelf()).toBe(before);
    }), 60_000);
});
