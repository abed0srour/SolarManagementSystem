/**
 * What the client page and the reports say after discounts and refunds.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { AuditService } from './audit.service';
import { NumberingService } from './numbering.service';
import { ClientsService } from '../clients/clients.service';
import { ReportsService } from '../reports/reports.service';
import { ServiceJobsService } from '../service-jobs/service-jobs.service';

const run = pgAvailable ? describe : describe.skip;

run('figures after discounts and refunds', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let clients: ClientsService;
  let reports: ReportsService;
  let jobs: ServiceJobsService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE figures TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/figures`;
    prisma = new PrismaService();
    const audit = new AuditService(prisma);
    clients = new ClientsService(prisma, audit, {} as never);
    reports = new ReportsService(prisma);
    jobs = new ServiceJobsService(prisma, audit, new NumberingService(prisma));

    await inStore(async () => {
      await prisma.client.create({ data: { id: 'f-client', name: 'Figures client' } });
      // $300 of panels with $30 off the whole order.
      await prisma.invoice.create({
        data: {
          id: 'f-inv', number: 'F-1', clientId: 'f-client', subtotal: 300, discountType: 'FIXED', discountValue: 30, total: 270, createdById: 'u1',
          items: { create: [{ productId: 'p1', description: 'Panel', quantity: 2, unitPrice: 150, lineTotal: 300 }] },
        },
      });
    });
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const owed = async () => (await clients.findOne('f-client')).outstandingBalance;

  it('takes a refund off only once it is completed', () =>
    inStore(async () => {
      const refund = await prisma.refund.create({
        data: { number: 'F-RF', invoiceId: 'f-inv', clientId: 'f-client', totalAmount: 135, createdById: 'u1' },
      });
      expect(await owed()).toBe(270);
      await prisma.refund.update({ where: { id: refund.id }, data: { status: 'COMPLETED' } });
      expect(await owed()).toBe(135);
      expect((await clients.findOne('f-client')).lifetimeValue).toBe(135);
      const [row] = (await clients.findAll({})).items.filter((c) => c.id === 'f-client');
      expect(row).toMatchObject({ billedTotal: 135, outstandingBalance: 135 });
      expect((await reports.receivables()).find((r) => r.id === 'f-inv')).toMatchObject({ total: 270, paidAmount: 0, balance: 135 });
    }), 60_000);

  it('counts the order discount in profit by product', () =>
    inStore(async () => {
      await prisma.refund.updateMany({ where: { invoiceId: 'f-inv' }, data: { status: 'REJECTED' } });
      const row = (await reports.profitByProduct()).find((r) => r.sku === 'SKU-1')!;
      expect(row.revenue).toBe(270);
      expect(row.profit).toBe(70);
    }), 60_000);

  it('keeps the day a job was finished', () =>
    inStore(async () => {
      await prisma.serviceJob.create({
        data: { id: 'f-job', number: 'F-J', clientId: 'f-client', status: 'COMPLETED', completedDate: new Date('2026-01-05'), createdById: 'u1' },
      });
      await jobs.update('u1', 'f-job', { status: 'COMPLETED', notes: 'typo fixed' } as never);
      expect((await prisma.serviceJob.findUnique({ where: { id: 'f-job' } }))!.completedDate).toEqual(new Date('2026-01-05'));
    }), 60_000);
});
