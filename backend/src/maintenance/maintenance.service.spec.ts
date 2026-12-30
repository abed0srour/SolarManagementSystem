import { MaintenanceService } from './maintenance.service';
import { NotificationsService } from '../notifications/notifications.service';

type Row = { type: string; entity: string; entityId: string; message: string; isRead: boolean };

/** One contract whose visit is due, and the stored alerts. */
function store() {
  const rows: Row[] = [];
  const contract = {
    id: 'c1',
    number: 'MC-1',
    nextVisitDate: new Date(Date.now() + 2 * 86400000),
    endDate: new Date(Date.now() + 200 * 86400000),
    installation: { number: 'IN-1', client: { name: 'Sami' } },
  };
  const state = { visitDue: true };
  const matches = (r: Row, where: any) =>
    r.type === where.type &&
    r.entity === where.entity &&
    (!where.entityId?.in || where.entityId.in.includes(r.entityId)) &&
    (!where.entityId?.notIn || !where.entityId.notIn.includes(r.entityId));
  return {
    rows,
    state,
    maintenanceContract: {
      updateMany: async () => ({ count: 0 }),
      // The visit query looks at nextVisitDate; the other one at endDate.
      findMany: async ({ where }: any) => (where.nextVisitDate && state.visitDue ? [contract] : []),
    },
    notification: {
      deleteMany: async ({ where }: any) => {
        for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], where)) rows.splice(i, 1);
      },
      findMany: async ({ where }: any) => rows.filter((r) => matches(r, where)),
      createMany: async ({ data }: any) => {
        for (const d of data) rows.push({ isRead: false, ...d });
      },
    },
  };
}

const sweep = { forEachActiveTenant: async (_label: string, job: any) => job() };

function setup() {
  const prisma = store();
  const notifications = new NotificationsService(prisma as any, sweep as any);
  const maintenance = new MaintenanceService(prisma as any, {} as any, {} as any, sweep as any, notifications);
  return { prisma, maintenance };
}

describe('maintenance alerts', () => {
  it('does not raise a read alert again the next day', async () => {
    const { prisma, maintenance } = setup();
    await maintenance.dailyChecks();
    expect(prisma.rows).toHaveLength(1);

    prisma.rows[0].isRead = true;
    await maintenance.dailyChecks();
    expect(prisma.rows).toHaveLength(1);
    expect(prisma.rows[0].isRead).toBe(true);
  });

  it('clears the alert once the visit is done, and raises it when the next one is due', async () => {
    const { prisma, maintenance } = setup();
    await maintenance.dailyChecks();
    prisma.rows[0].isRead = true;

    prisma.state.visitDue = false;
    await maintenance.dailyChecks();
    expect(prisma.rows).toHaveLength(0);

    prisma.state.visitDue = true;
    await maintenance.dailyChecks();
    expect(prisma.rows).toEqual([expect.objectContaining({ type: 'MAINTENANCE_VISIT_DUE', isRead: false })]);
  });
});
