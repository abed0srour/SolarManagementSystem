import { WorkersService } from './workers.service';

describe('the day an attendance entry is for', () => {
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'Asia/Beirut'; // ahead of UTC, as the store's PC is
  });
  afterAll(() => {
    process.env.TZ = zone;
  });

  it('is saved, listed and paid as the day that was typed', async () => {
    const asked: any[] = [];
    const prisma = {
      worker: { findUnique: async () => ({ id: 'w', expectedHoursPerDay: 8, dailyRate: 10 }) },
      attendanceEntry: {
        upsert: async (args: any) => asked.push(args.create.date),
        findMany: async (args: any) => (asked.push(args.where.date.gte, args.where.date.lte), []),
      },
    };
    const service = new WorkersService(prisma as never, { log: jest.fn() } as never);

    await service.logAttendance('u1', 'w', { date: '2026-12-31' } as never);
    await service.attendance('w', '2026-12-01', '2026-12-31');
    await service.payroll('w', '2026-12-01', '2026-12-31');

    expect(asked.map((d: Date) => d.toISOString().slice(0, 10))).toEqual([
      '2026-12-31', '2026-12-01', '2026-12-31', '2026-12-01', '2026-12-31',
    ]);
  });
});
