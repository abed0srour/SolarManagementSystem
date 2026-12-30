/**
 * Store credit against a real database: the balance always equals its history,
 * money is counted once, and a refund gives back only what was paid.
 */
import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { businessDay } from './business-day';
import { AuditService } from './audit.service';
import { NumberingService } from './numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { PaymentsService } from '../payments/payments.service';
import { RefundsService } from '../refunds/refunds.service';
import { ReportsService } from '../reports/reports.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';
import { RefundMethod } from '@prisma/client';

const run = pgAvailable ? describe : describe.skip;

run('store credit', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let payments: PaymentsService;
  let salesOrders: SalesOrdersService;
  let refunds: RefundsService;
  let reports: ReportsService;
  let pdf: InvoicePdfService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE credit TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/credit`;
    prisma = new PrismaService();

    const audit = new AuditService(prisma);
    const numbering = new NumberingService(prisma);
    const invoices = new InvoicesService(prisma, audit, numbering);
    payments = new PaymentsService(prisma, audit, numbering, invoices);
    salesOrders = new SalesOrdersService(prisma, audit, numbering, {} as never, invoices, payments);
    refunds = new RefundsService(prisma, audit, numbering, {} as never, salesOrders);
    reports = new ReportsService(prisma);
    pdf = new InvoicePdfService(prisma, {} as never);

    await inStore(async () => {
      for (const entity of ['PAYMENT', 'INVOICE', 'REFUND']) {
        await prisma.numberSequence.upsert({
          where: { tenantId_entity: { tenantId: TENANT, entity } },
          create: { entity, prefix: entity.slice(0, 3), nextNumber: 1 },
          update: {},
        });
      }
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const client = (id: string) => prisma.client.create({ data: { id, name: id } });
  /** An order of one custom line with its invoice. */
  const sale = async (id: string, clientId: string, total: number) => {
    await prisma.salesOrder.create({
      data: { id, number: id, clientId, warehouseId: 'w1', status: 'CONFIRMED', subtotal: total, total, createdById: 'u1' },
    });
    await prisma.invoice.create({
      data: {
        id: `inv-${id}`, number: `inv-${id}`, type: 'SALE', clientId, salesOrderId: id, subtotal: total, total, createdById: 'u1',
        items: { create: { description: 'Work', quantity: 10, unitPrice: total / 10, lineTotal: total } },
      },
    });
  };
  /** The balance, which must be what its history adds up to. */
  const credit = async (clientId: string) => {
    const balance = Number((await prisma.client.findUnique({ where: { id: clientId } }))!.storeCredit);
    const history = await prisma.storeCreditEntry.findMany({ where: { clientId } });
    expect(history.reduce((s, e) => s + Number(e.amount), 0)).toBeCloseTo(balance, 2);
    return balance;
  };
  const cashToday = async () => {
    const day = businessDay(new Date());
    const flow = await reports.cashFlow(day, day);
    return { in: flow.totalIn, out: flow.totalOut };
  };
  /** Refund `tenths` tenths of a sale, then approve and complete it. */
  const refund = async (id: string, total: number, tenths: number, method: RefundMethod, creditAmount?: number) => {
    const made = await refunds.create('u1', {
      invoiceId: `inv-${id}`, method, creditAmount,
      items: [{ description: 'Work', quantity: tenths, unitPrice: total / 10 }],
    });
    await refunds.approve('u1', made.id);
    await refunds.complete('u1', made.id, 'w1');
    const done = (await prisma.refund.findUnique({ where: { id: made.id } }))!;
    return { cash: Number(done.cashAmount), credit: Number(done.creditAmount) };
  };

  it('keeps deposits, pay-backs and spending in step with the history', () =>
    inStore(async () => {
      await client('dep');
      await sale('dep-so', 'dep', 100);
      const before = await cashToday();
      const deposit = await payments.create('u1', { direction: 'INCOMING', clientId: 'dep', method: 'CASH', amount: 80 });
      await payments.create('u1', { direction: 'OUTGOING', clientId: 'dep', method: 'CASH', amount: 10 });
      await expect(payments.create('u1', { direction: 'OUTGOING', clientId: 'dep', method: 'CASH', amount: 500 })).rejects.toThrow(
        'Insufficient',
      );
      await salesOrders.pay('u1', 'dep-so', { method: 'STORE_CREDIT', amount: 60 });
      expect(await credit('dep')).toBe(10);
      // Spending credit is not cash.
      const after = await cashToday();
      expect([after.in - before.in, after.out - before.out]).toEqual([80, 10]);

      await expect(payments.remove('u1', deposit.id)).rejects.toThrow('already been used');
      const spent = (await prisma.payment.findFirst({ where: { clientId: 'dep', method: 'STORE_CREDIT' } }))!;
      await payments.remove('u1', spent.id);
      // Ten of it was handed back, so the whole deposit cannot go yet.
      await expect(payments.remove('u1', deposit.id)).rejects.toThrow('already been used');
      const payout = (await prisma.payment.findFirst({ where: { clientId: 'dep', direction: 'OUTGOING' } }))!;
      await payments.remove('u1', payout.id);
      await payments.remove('u1', deposit.id);
      expect(await credit('dep')).toBe(0);
    }), 60_000);

  it('keeps a confirmed overpayment as credit, once', () =>
    inStore(async () => {
      await client('over');
      await sale('over-so', 'over', 100);
      const before = await cashToday();
      const dto = { requestId: randomUUID(), method: 'CASH' as const, amount: 130 };
      await expect(salesOrders.pay('u1', 'over-so', dto)).rejects.toThrow('exceeds');
      await expect(salesOrders.pay('u1', 'over-so', { ...dto, creditExtra: 10 })).rejects.toThrow('balance changed');
      await salesOrders.pay('u1', 'over-so', { ...dto, creditExtra: 30 });
      await salesOrders.pay('u1', 'over-so', { ...dto, creditExtra: 30 });
      expect(await credit('over')).toBe(30);
      expect((await cashToday()).in - before.in).toBe(130);

      await sale('over-so2', 'over', 50);
      const inv = { requestId: randomUUID(), direction: 'INCOMING' as const, invoiceId: 'inv-over-so2', method: 'CASH' as const, amount: 70, creditExtra: 20 };
      await payments.create('u1', inv);
      await payments.create('u1', inv);
      expect(await credit('over')).toBe(50);

      // The statement shows the bills settled; credit is not mixed into the debt.
      const statement = (await pdf.getClientStatementData('over')) as { closingBalance: number };
      expect(statement.closingBalance).toBe(0);
    }), 60_000);

  it('gives back from a refund only what was paid beyond the smaller bill', () =>
    inStore(async () => {
      await client('ref');
      await sale('unpaid', 'ref', 100);
      expect(await refund('unpaid', 100, 5, 'STORE_CREDIT')).toEqual({ cash: 0, credit: 0 });

      await sale('part', 'ref', 100);
      await salesOrders.pay('u1', 'part', { method: 'CASH', amount: 70 });
      await expect(refunds.preview({ invoiceId: 'inv-part', amount: 50 })).resolves.toEqual({ owed: 30, handBack: 20 });

      await sale('split', 'ref', 500);
      await salesOrders.pay('u1', 'split', { method: 'CASH', amount: 500 });
      const before = await cashToday();
      expect(await refund('split', 500, 10, 'SPLIT', 200)).toEqual({ cash: 300, credit: 200 });
      expect((await cashToday()).out - before.out).toBe(300);
      expect(await credit('ref')).toBe(200);

      // Refunded goods are no longer owed.
      await refund('part', 100, 5, 'CASH');
      await expect(salesOrders.pay('u1', 'part', { method: 'CASH', amount: 1 })).rejects.toThrow();
      const statement = (await pdf.getClientStatementData('ref')) as { closingBalance: number };
      expect(statement.closingBalance).toBe(50) // the unpaid sale still owes half;
    }), 60_000);
});
