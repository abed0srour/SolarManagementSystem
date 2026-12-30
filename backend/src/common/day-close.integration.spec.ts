/** Counting the drawer: what is expected, and what carries to the next day. */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from './tenant-context';
import { ReportsService } from '../reports/reports.service';
import { DayCloseService } from '../day-close/day-close.service';

const run = pgAvailable ? describe : describe.skip;

run('day close', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let days: DayCloseService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);
  const cash = (number: string, day: string, amount: number, direction = 'INCOMING', method = 'CASH') =>
    prisma.payment.create({
      data: { number, amount, direction: direction as never, method: method as never, paymentDate: new Date(`${day}T09:00:00.000Z`), createdById: 'u1' },
    });

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE day_close TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/day_close`;
    prisma = new PrismaService();
    days = new DayCloseService(prisma, new ReportsService(prisma), { log: async () => {} } as never);
  }, 240_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    process.env.DATABASE_URL = saved;
    await cluster.stop();
  });

  it('adds the day up, and carries the count over later movements and skipped days', () =>
    inStore(async () => {
      expect((await days.get('2026-03-01')).carried).toBeNull();

      await cash('dc-1', '2026-03-01', 500);
      await cash('dc-2', '2026-03-01', 80, 'OUTGOING');
      await cash('dc-3', '2026-03-01', 900, 'INCOMING', 'WHISH');
      const taken = { requestId: '11111111-1111-4111-8111-111111111111', day: '2026-03-01', amount: -20 };
      await days.addMovement('u1', taken);
      await days.addMovement('u1', taken);

      const close = await days.save('u1', { day: '2026-03-01', openingCash: 100, countedCash: 495 });
      expect([Number(close.cashIn), Number(close.cashOut), close.carriedCash]).toEqual([500, 100, null]);
      expect((await days.get('2026-03-02')).carried).toBe(495);

      // Sold after the count, and on a day nobody closed.
      await cash('dc-4', '2026-03-01', 30);
      await cash('dc-5', '2026-03-03', 40);
      expect((await days.get('2026-03-05')).carried).toBe(565);

      // Counting the same day again replaces the count.
      await days.save('u1', { day: '2026-03-01', openingCash: 100, countedCash: 530 });
      expect((await days.get('2026-03-02')).carried).toBe(530);
      expect((await days.get('2026-03-02')).history).toHaveLength(1);

      await days.removeMovement('u1', taken.requestId);
      expect((await days.get('2026-03-01')).cashOut).toBe(80);
    }), 120_000);

  it('refuses a day that has not come', () =>
    inStore(async () => {
      await expect(days.get('2999-01-01')).rejects.toThrow('not come yet');
    }));
});
