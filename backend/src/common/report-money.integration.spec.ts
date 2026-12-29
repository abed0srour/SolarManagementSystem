/**
 * The reports' money: what suppliers and clients are still owed, and what went
 * through the cash drawer.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { ReportsService } from '../reports/reports.service';

const run = pgAvailable ? describe : describe.skip;

run('report money', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let reports: ReportsService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);
  const when = new Date('2026-02-10T09:00:00.000Z');

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE report_money TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/report_money`;
    prisma = new PrismaService();
    reports = new ReportsService(prisma);

    await inStore(async () => {
      await prisma.client.create({ data: { id: 'rm-client', name: 'Report client' } });
      await prisma.supplier.create({ data: { id: 'rm-supplier', name: 'Report supplier' } });
      const order = (id: string, total: number, paidAmount: number, createdAt: string) =>
        prisma.purchaseOrder.create({
          data: { id, number: id, supplierId: 'rm-supplier', warehouseId: 'w1', status: 'RECEIVED', subtotal: total, total, paidAmount, createdById: 'u1', createdAt: new Date(createdAt) },
        });
      await order('rm-po1', 300, 0, '2026-01-01');
      await order('rm-po2', 500, 100, '2026-01-02');
      const pay = (number: string, data: Record<string, unknown>) =>
        prisma.payment.create({
          data: { number, direction: 'INCOMING', method: 'CASH', amount: 0, paymentDate: when, createdAt: when, createdById: 'u1', ...data } as never,
        });
      // Money to the supplier with no order behind it.
      await pay('rm-onaccount', { direction: 'OUTGOING', supplierId: 'rm-supplier', amount: 200 });

      const invoice = (id: string, total: number, paidAmount: number) =>
        prisma.invoice.create({
          data: { id, number: id, clientId: 'rm-client', status: paidAmount ? 'PARTIALLY_PAID' : 'UNPAID', subtotal: total, total, paidAmount, createdById: 'u1', issueDate: when },
        });
      await invoice('rm-unpaid', 100, 0);
      await invoice('rm-part', 100, 70);
      await pay('rm-part-cash', { invoiceId: 'rm-part', clientId: 'rm-client', amount: 70 });
      await pay('rm-whish', { method: 'WHISH', clientId: 'rm-client', amount: 40 });
      await pay('rm-credit', { method: 'STORE_CREDIT', clientId: 'rm-client', amount: 999 });
      await prisma.expense.create({ data: { number: 'rm-exp', description: 'Fuel', amount: 15, expenseDate: when, createdById: 'u1' } });
      // 100 unpaid and refunded in full hands nothing back; 50 off a bill with 30 still owed hands back 20.
      const refund = (id: string, invoiceId: string, totalAmount: number) =>
        prisma.refund.create({
          data: { id, number: id, invoiceId, clientId: 'rm-client', status: 'COMPLETED', totalAmount, createdById: 'u1', createdAt: new Date(when.getTime() + 1000) },
        });
      await refund('rm-r1', 'rm-unpaid', 100);
      await refund('rm-r2', 'rm-part', 50);
      // 01:00 on the 11th in Beirut.
      await pay('rm-late', { clientId: 'rm-client', amount: 5, paymentDate: new Date('2026-02-10T23:00:00.000Z') });
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  it('lists the purchase orders still to be paid, money on account off the oldest first', () =>
    inStore(async () => {
      const rows = await reports.payables();
      expect(rows.map((r) => [r.number, r.total, r.paidAmount, r.balance])).toEqual([
        ['rm-po1', 300, 200, 100],
        ['rm-po2', 500, 100, 400],
      ]);
    }));

  it('takes refunds off what clients owe', () =>
    inStore(async () => {
      const rows = await reports.receivables();
      expect(rows.filter((r) => r.balance > 0)).toEqual([]);
    }));

  it('counts the cash drawer alone, by Beirut day', () =>
    inStore(async () => {
      const flow = await reports.cashFlow('2026-02-10', '2026-02-11');
      expect(flow.days).toEqual([
        { date: '2026-02-10', in: 70, out: 235, net: -165 },
        { date: '2026-02-11', in: 5, out: 0, net: 5 },
      ]);
      expect([flow.totalIn, flow.totalOut, flow.net]).toEqual([75, 235, -160]);
      expect(flow.other).toEqual([{ method: 'WHISH', in: 40, out: 0, net: 40 }]);
    }));

  it('shows the same figures on the dashboard', () =>
    inStore(async () => {
      const { kpis } = await reports.dashboard('2026-02-01', '2026-02-28');
      expect([kpis.accountsPayable, kpis.accountsReceivable]).toEqual([500, 0]);
    }));
});
