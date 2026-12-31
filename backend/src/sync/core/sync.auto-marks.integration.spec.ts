/**
 * Scheduled jobs mark records overdue or expired on their own. That must not block sync,
 * while every other disagreement between the two sides still does.
 */
import type { Pool } from 'pg';
import { MaintenanceService } from '../../maintenance/maintenance.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { runAsTenant } from '../../common/tenant-context';
import { applyBatch, appliedBatchIds } from './apply';
import { schemaFingerprint } from './schema-fingerprint';
import { SyncClient } from './sync-client';
import { SyncTransport } from './types';
import { pgAvailable, TENANT, TestCluster } from './test-harness';

const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(120_000);

d('sync and the marks made by scheduled jobs', () => {
  const cluster = new TestCluster();
  let cloud: Pool;
  let local: Pool;
  let localName: string;
  let client: SyncClient;

  const direct = (): SyncTransport => ({
    schema: () => schemaFingerprint(cloud),
    applied: (ids) => appliedBatchIds(cloud, TENANT, ids),
    push: (b) => applyBatch(cloud, TENANT, b),
  });
  const invoice = async (db: Pool) =>
    (await db.query(`SELECT "status"::text, "paidAmount"::float8 AS paid, "notes" FROM "Invoice" WHERE id = 'inv'`)).rows[0];
  const set = (db: Pool, changes: string, table = 'Invoice', id = 'inv') => db.query(`UPDATE "${table}" SET ${changes} WHERE id = '${id}'`);
  const MARK = `"status" = 'OVERDUE'`;
  const PAY = `"paidAmount" = "paidAmount" + 40, "status" = 'PARTIALLY_PAID'`;

  beforeAll(async () => {
    await cluster.start();
  }, 240_000);
  afterAll(async () => {
    await cluster.stop();
  });

  beforeEach(async () => {
    const p = await cluster.pair();
    ({ cloud, local, localName } = p);
    client = new SyncClient(local, direct(), 'dev1');
    // Written on the desktop and pushed, so both sides start identical. All dates are long past.
    await local.query(`
      INSERT INTO "Client" ("id","name","tenantId") VALUES ('cl','Client','${TENANT}');
      INSERT INTO "Invoice" ("id","number","type","clientId","total","subtotal","dueDate","createdById","tenantId")
        VALUES ('inv','INV-1','SALE','cl',100,100,'2020-01-01','u1','${TENANT}');
      INSERT INTO "PaymentSchedule" ("id","invoiceId","installmentNo","dueDate","amount","tenantId")
        VALUES ('ps','inv',1,'2020-01-01',100,'${TENANT}');
      INSERT INTO "Quotation" ("id","number","clientId","status","validUntil","createdById","tenantId")
        VALUES ('quo','Q-1','cl','SENT','2020-01-01','u1','${TENANT}');
      INSERT INTO "Installation" ("id","number","clientId","createdById","tenantId") VALUES ('ins','I-1','cl','u1','${TENANT}');
      INSERT INTO "MaintenanceContract" ("id","number","installationId","startDate","endDate","tenantId")
        VALUES ('mc','MC-1','ins','2019-01-01','2020-01-01','${TENANT}');
    `);
    expect((await client.run()).status).toBe('OK');
  });
  afterEach(async () => {
    await Promise.allSettled([cloud.end(), local.end()]);
  });

  it('both sides marking the same records is not a conflict', async () => {
    for (const db of [local, cloud]) {
      await set(db, MARK);
      await set(db, MARK, 'PaymentSchedule', 'ps');
      await set(db, `"status" = 'EXPIRED'`, 'Quotation', 'quo');
      await set(db, `"status" = 'EXPIRED'`, 'MaintenanceContract', 'mc');
    }
    expect((await client.run()).status).toBe('OK');
  });

  it('a payment taken offline lands on an invoice the website has since marked overdue', async () => {
    await set(local, PAY);
    await set(cloud, MARK);
    expect((await client.run()).status).toBe('OK');
    expect(await invoice(cloud)).toMatchObject({ status: 'PARTIALLY_PAID', paid: 40 });
  });

  it('an offline edit keeps the website mark', async () => {
    await set(local, `"notes" = 'called the client'`);
    await set(cloud, MARK);
    expect((await client.run()).status).toBe('OK');
    expect(await invoice(cloud)).toMatchObject({ status: 'OVERDUE', notes: 'called the client' });
  });

  it('a mark made offline gives way to what the website did', async () => {
    await set(local, MARK);
    await set(cloud, PAY);
    expect((await client.run()).status).toBe('OK');
    expect(await invoice(cloud)).toMatchObject({ status: 'PARTIALLY_PAID', paid: 40 });
  });

  it('adds up payments taken on both sides', async () => {
    await set(local, PAY);
    await set(cloud, PAY);
    expect((await client.run()).status).toBe('OK');
    expect(await invoice(cloud)).toMatchObject({ status: 'PARTIALLY_PAID', paid: 80 });
  });

  it('still refuses when the website changed more than the mark', async () => {
    await set(local, PAY);
    await set(cloud, `${MARK}, "notes" = 'edited online'`);
    expect((await client.run()).status).toBe('PARKED');
    expect(await invoice(cloud)).toMatchObject({ status: 'OVERDUE', paid: 0 });
  });

  it('does not treat a status a person set before its date as a job mark', async () => {
    await set(local, `"validUntil" = '2099-01-01'`, 'Quotation', 'quo');
    expect((await client.run()).status).toBe('OK');
    await set(local, `"status" = 'EXPIRED'`, 'Quotation', 'quo');
    await set(cloud, `"status" = 'ACCEPTED'`, 'Quotation', 'quo');
    expect((await client.run()).status).toBe('PARKED');
  });

  it('jobs: the desktop alerts without marking, and the alert outlives the mark', async () => {
    const before = { url: process.env.DATABASE_URL, mode: process.env.DESKTOP_MODE };
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/${localName}`;
    const prisma = new PrismaService();
    const notifications = new NotificationsService(prisma, {} as never);
    const maintenance = new MaintenanceService(prisma, {} as never, {} as never, {
      forEachActiveTenant: async (_: string, job: () => Promise<void>) => runAsTenant(TENANT, job),
    } as never, notifications);
    const statuses = async () =>
      (
        await local.query(`SELECT (SELECT "status"::text FROM "Invoice") AS invoice, (SELECT "status"::text FROM "PaymentSchedule") AS installment,
                                  (SELECT "status"::text FROM "Quotation") AS quote, (SELECT "status"::text FROM "MaintenanceContract") AS contract`)
      ).rows[0];
    const alerts = () => runAsTenant(TENANT, () => prisma.notification.count({ where: { type: 'PAYMENT_OVERDUE' } }));
    const runJobs = async () => {
      await runAsTenant(TENANT, async () => {
        await notifications.checkOverduePayments();
        await notifications.checkExpiringQuotations();
      });
      await maintenance.dailyChecks();
    };
    try {
      process.env.DESKTOP_MODE = '1';
      await runJobs();
      expect(await statuses()).toEqual({ invoice: 'UNPAID', installment: 'PENDING', quote: 'SENT', contract: 'ACTIVE' });
      expect(await alerts()).toBe(2);

      delete process.env.DESKTOP_MODE;
      await runJobs();
      await runJobs(); // the second run used to delete the alerts of what the first had marked
      expect(await statuses()).toEqual({ invoice: 'OVERDUE', installment: 'OVERDUE', quote: 'EXPIRED', contract: 'EXPIRED' });
      expect(await alerts()).toBe(2);
    } finally {
      await prisma.$disconnect();
      process.env.DATABASE_URL = before.url;
      if (before.mode === undefined) delete process.env.DESKTOP_MODE;
      else process.env.DESKTOP_MODE = before.mode;
    }
  });
});
