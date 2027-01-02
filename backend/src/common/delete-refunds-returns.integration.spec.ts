/**
 * Deleting only takes a record off the list, so whatever has moved goods or
 * money stays, and a deleted refund that was waiting is out of play.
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
import { PurchaseReturnsService } from '../purchase-returns/purchase-returns.service';
import { RefundsService } from '../refunds/refunds.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';

const run = pgAvailable ? describe : describe.skip;

run('deleting refunds and purchase returns', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let salesOrders: SalesOrdersService;
  let refunds: RefundsService;
  let returns: PurchaseReturnsService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE deleting TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/deleting`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    const numbering = new NumberingService(prisma);
    const stock = new StockService(prisma, audit, {} as never);
    const invoices = new InvoicesService(prisma, audit, numbering);
    const payments = new PaymentsService(prisma, audit, numbering, invoices);
    salesOrders = new SalesOrdersService(prisma, audit, numbering, stock, invoices, payments);
    refunds = new RefundsService(prisma, audit, numbering, stock, salesOrders);
    returns = new PurchaseReturnsService(prisma, audit, numbering, stock);

    await inStore(async () => {
      for (const entity of ['INVOICE', 'REFUND']) {
        await prisma.numberSequence.upsert({
          where: { tenantId_entity: { tenantId: TENANT, entity } },
          create: { entity, prefix: entity.slice(0, 3), nextNumber: 1 },
          update: {},
        });
      }
      await prisma.client.create({ data: { id: 'dr-client', name: 'Deleting client' } });
      await prisma.supplier.create({ data: { id: 'dr-supplier', name: 'Deleting supplier' } });
      const { subCategoryId } = (await prisma.product.findUnique({ where: { id: 'p1' } }))!;
      await prisma.product.create({
        data: { id: 'dr-product', sku: 'DR-1', name: 'Cable', subCategoryId, costPrice: 10, salePrice: 50, trackSerials: false },
      });
      await prisma.$transaction((tx) =>
        stock.adjustStock(tx, { productId: 'dr-product', warehouseId: 'w1', delta: 100, type: 'IN', userId: 'u1' }),
      );
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  /** A confirmed, unpaid order for two of the product at 50. */
  const sell = async (id: string) => {
    await prisma.salesOrder.create({
      data: { id, number: id, clientId: 'dr-client', warehouseId: 'w1', subtotal: 100, total: 100, createdById: 'u1' },
    });
    await prisma.salesOrderItem.create({
      data: { salesOrderId: id, productId: 'dr-product', quantity: 2, unitPrice: 50, lineTotal: 100 },
    });
    await salesOrders.confirm('u1', id);
    return (await prisma.invoice.findFirst({ where: { salesOrderId: id } }))!.id;
  };
  const raise = (invoiceId: string, quantity = 2) =>
    refunds.create('u1', { invoiceId, items: [{ productId: 'dr-product', quantity, unitPrice: 50 }] });
  const read = (id: string) => prisma.refund.findUnique({ where: { id } });

  it('keeps a completed refund', () =>
    inStore(async () => {
      const refund = await raise(await sell('dr-done'), 1);
      await refunds.approve('u1', refund.id);
      await refunds.complete('u1', refund.id, 'w1');
      await expect(refunds.remove('u1', refund.id)).rejects.toThrow('cannot be deleted');
      expect((await read(refund.id))!.deletedAt).toBeNull();
    }), 60_000);

  it('takes a deleted waiting refund out of play', () =>
    inStore(async () => {
      const invoiceId = await sell('dr-waiting');
      const pending = await raise(invoiceId, 1);
      const approved = await raise(invoiceId, 1);
      await refunds.approve('u1', approved.id);
      await refunds.remove('u1', pending.id);
      await refunds.remove('u1', approved.id);

      await expect(refunds.approve('u1', pending.id)).rejects.toThrow('deleted');
      await expect(refunds.reject('u1', pending.id)).rejects.toThrow('deleted');
      await expect(refunds.complete('u1', approved.id, 'w1')).rejects.toThrow('deleted');

      // Their items are free to refund again, and then neither can come back.
      const again = await raise(invoiceId, 2);
      await expect(refunds.restore('u1', pending.id)).rejects.toThrow('refunded since');
      await refunds.reject('u1', again.id);
      await refunds.restore('u1', pending.id);
      await refunds.restore('u1', approved.id);
      await expect(raise(invoiceId, 1)).rejects.toThrow('exceeds invoiced quantity');
    }), 60_000);

  it('does not restore a refund onto a cancelled invoice', () =>
    inStore(async () => {
      const refund = await raise(await sell('dr-cancelled'));
      await refunds.remove('u1', refund.id);
      await salesOrders.cancel('u1', 'dr-cancelled');
      await expect(refunds.restore('u1', refund.id)).rejects.toThrow('cancelled or replaced');
    }), 60_000);

  it('still counts a completed refund that was deleted before this rule', () =>
    inStore(async () => {
      const invoiceId = await sell('dr-old');
      const refund = await raise(invoiceId, 1);
      await refunds.approve('u1', refund.id);
      await refunds.complete('u1', refund.id, 'w1');
      await prisma.refund.update({ where: { id: refund.id }, data: { deletedAt: new Date() } });
      await expect(raise(invoiceId, 2)).rejects.toThrow('already returned 1');
      await refunds.restore('u1', refund.id);
    }), 60_000);

  it('never ends up with a completed refund deleted', () =>
    inStore(async () => {
      for (const n of [1, 2, 3, 4, 5]) {
        const refund = await raise(await sell(`dr-race-${n}`), 1);
        await refunds.approve('u1', refund.id);
        const both = await Promise.allSettled([
          refunds.complete('u1', refund.id, 'w1'),
          refunds.remove('u1', refund.id),
        ]);
        expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const now = (await read(refund.id))!;
        expect(now.status === 'COMPLETED' && now.deletedAt !== null).toBe(false);
      }
    }), 120_000);

  it('keeps a return made from a purchase order, and deletes a hand-typed one', () =>
    inStore(async () => {
      await prisma.purchaseOrder.create({
        data: {
          id: 'dr-po', number: 'dr-po', supplierId: 'dr-supplier', warehouseId: 'w1',
          status: 'RECEIVED', subtotal: 100, total: 100, createdById: 'u1',
        },
      });
      const base = { supplierId: 'dr-supplier', totalAmount: 10, createdById: 'u1', items: [] };
      await prisma.supplierReturn.create({
        data: { ...base, id: 'dr-from-po', number: 'dr-from-po', purchaseOrderId: 'dr-po', warehouseId: 'w1' },
      });
      await prisma.supplierReturn.create({ data: { ...base, id: 'dr-manual', number: 'dr-manual' } });

      await expect(returns.remove('u1', 'dr-from-po')).rejects.toThrow('cannot be deleted');
      await returns.remove('u1', 'dr-manual');
      await expect(prisma.supplierReturn.findUnique({ where: { id: 'dr-manual' } })).resolves.toMatchObject({
        deletedAt: expect.any(Date),
      });
    }), 60_000);

  /** Four of the product bought and paid for, received into w1. */
  const buy = async (id: string, paid: number) => {
    await prisma.purchaseOrder.create({
      data: {
        id, number: id, supplierId: 'dr-supplier', warehouseId: 'w1',
        status: 'RECEIVED', subtotal: 40, total: 40, paidAmount: paid, createdById: 'u1',
        items: { create: { productId: 'dr-product', quantity: 4, receivedQty: 4, unitCost: 10, lineTotal: 40 } },
      },
    });
  };
  const stockNow = async () =>
    (await prisma.stockLevel.findFirst({ where: { productId: 'dr-product', warehouseId: 'w1' } }))!.quantity;
  const orderNow = async (id: string) => {
    const po = (await prisma.purchaseOrder.findUnique({ where: { id }, include: { items: true } }))!;
    return { returned: Number(po.returnedAmount), paid: Number(po.paidAmount), returnedQty: po.items[0].returnedQty };
  };
  const sendBack = async (purchaseOrderId: string) => {
    for (const entity of ['SUPPLIER_RETURN', 'PAYMENT']) {
      await prisma.numberSequence.upsert({
        where: { tenantId_entity: { tenantId: TENANT, entity } },
        create: { entity, prefix: entity.slice(0, 3), nextNumber: 1 },
        update: {},
      });
    }
    return returns.create('u1', { purchaseOrderId, items: [{ productId: 'dr-product', quantity: 3 }] });
  };

  it('cancels a return: goods, order and money go back, once', () =>
    inStore(async () => {
      await buy('dr-cash', 40);
      const before = Number(await stockNow());
      const ret = await sendBack('dr-cash');
      expect(await orderNow('dr-cash')).toEqual({ returned: 30, paid: 10, returnedQty: 3 });

      await expect(returns.cancel('u1', ret.id, 'Entered by mistake', false)).rejects.toThrow('finance.write');
      const both = await Promise.allSettled([
        returns.cancel('u1', ret.id, 'Entered by mistake'),
        returns.cancel('u1', ret.id, 'Entered by mistake'),
      ]);
      expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);

      expect(Number(await stockNow())).toBe(before);
      expect(await orderNow('dr-cash')).toEqual({ returned: 0, paid: 40, returnedQty: 0 });
      expect(await prisma.payment.count({ where: { purchaseOrderId: 'dr-cash', deletedAt: null } })).toBe(0);
      await expect(returns.findOne(ret.id)).resolves.toMatchObject({ cancelled: true });
      await expect(returns.findAll({ status: 'CANCELLED' })).resolves.toMatchObject({ total: 1 });
      await expect(returns.restore('u1', ret.id)).rejects.toThrow('cannot be restored');
      await expect(returns.setStatus('u1', ret.id, { status: 'SENT' })).rejects.toThrow('cancelled or deleted');
    }), 60_000);

  it('cancels a return taken off the bill, but not a closed one', () =>
    inStore(async () => {
      await buy('dr-credit', 0);
      const ret = await sendBack('dr-credit');
      await returns.setStatus('u1', ret.id, { status: 'CLOSED' });
      await expect(returns.cancel('u1', ret.id, 'x')).rejects.toThrow('replaced or closed');
      await returns.setStatus('u1', ret.id, { status: 'CREDITED' });
      await returns.cancel('u1', ret.id, 'x', false);
      expect(await orderNow('dr-credit')).toEqual({ returned: 0, paid: 0, returnedQty: 0 });
    }), 60_000);
});
