/** A raise leaves the days already worked at the pay they were worked at. */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { businessDay } from './business-day';
import { WorkersService } from '../workers/workers.service';

const run = pgAvailable ? describe : describe.skip;

run('pay history', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let workers: WorkersService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE pay_history TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/pay_history`;
    prisma = new PrismaService();
    workers = new WorkersService(prisma, { log: jest.fn() } as never);
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const day = (id: string, date: string, more: Record<string, unknown> = {}) =>
    workers.logAttendance('u1', id, { date, hoursWorked: 8, ...more });
  const gross = async (id: string, from: string, to: string) => (await workers.payroll(id, from, to)).totals.gross;

  it('keeps old days at the old pay, and prices days from the chosen date at the new one', () =>
    inStore(async () => {
      const { id } = await workers.create('u1', { name: 'Daily', dailyRate: 20 });
      await day(id, '2026-03-01');
      // A day from before pay was saved with each one.
      await prisma.attendanceEntry.create({ data: { workerId: id, date: new Date('2026-02-01'), hoursWorked: 8 } });
      await day(id, '2026-03-10');

      await workers.update('u1', id, { dailyRate: 30, payFrom: '2026-03-05' } as never);
      expect(await gross(id, '2026-02-01', '2026-02-28')).toBe(20);
      expect(await gross(id, '2026-03-01', '2026-03-04')).toBe(20);
      expect(await gross(id, '2026-03-05', '2026-03-31')).toBe(30);

      // Correcting an old day keeps its pay.
      await day(id, '2026-03-01', { bonus: 5 });
      expect(await gross(id, '2026-03-01', '2026-03-04')).toBe(20);

      // A change that is not about pay leaves every day as it was.
      await workers.update('u1', id, { jobTitle: 'Installer' } as never);
      expect(await gross(id, '2026-02-01', '2026-03-31')).toBe(70);
    }));

  it('keeps daily days daily after a switch to hourly pay, late charges included', () =>
    inStore(async () => {
      const { id } = await workers.create('u1', { name: 'Switcher', dailyRate: 40, lateDeductionPerHour: 2 });
      await day(id, '2026-03-01', { lateHours: 1 });
      await workers.update('u1', id, { payBasis: 'HOURLY', hourlyRate: 6, lateDeductionPerHour: 3 } as never);
      const today = businessDay(new Date());
      await day(id, today, { lateHours: 1 });

      const old = await workers.payroll(id, '2026-03-01', '2026-03-01');
      expect([old.totals.gross, old.totals.deductions]).toEqual([40, 2]);
      const now = await workers.payroll(id, today, today);
      expect([now.totals.gross, now.totals.deductions]).toEqual([48, 3]);
    }));

  it('refuses new pay that starts after today', () =>
    inStore(async () => {
      const { id } = await workers.create('u1', { name: 'Future', dailyRate: 10 });
      await expect(workers.update('u1', id, { dailyRate: 11, payFrom: '2999-01-01' } as never)).rejects.toThrow('after today');
    }));
});
