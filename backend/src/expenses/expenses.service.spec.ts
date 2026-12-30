import { ExpensesService } from './expenses.service';

function setup() {
  const rows: any[] = [];
  const prisma = {
    expense: {
      findFirst: async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
      create: jest.fn(async ({ data }: any) => {
        rows.push(data);
        return data;
      }),
    },
  };
  const numbering = { next: jest.fn(async () => `EXP-${rows.length + 1}`) };
  const service = new ExpensesService(prisma as any, { log: jest.fn() } as any, numbering as any);
  return { service, rows, numbering };
}

const rent = { category: 'RENT' as const, description: 'Shop rent', amount: 100 };

describe('a new expense sent twice', () => {
  it('is saved once when the second carries the same request id', async () => {
    const { service, rows, numbering } = setup();
    const requestId = '11111111-1111-4111-8111-111111111111';
    const first = await service.create('u1', { ...rent, requestId });
    const second = await service.create('u1', { ...rent, requestId });
    expect(second).toBe(first);
    expect(rows).toHaveLength(1);
    expect(numbering.next).toHaveBeenCalledTimes(1);
  });

  it('is two expenses when no request id is sent', async () => {
    const { service, rows } = setup();
    await service.create('u1', rent);
    await service.create('u1', rent);
    expect(rows).toHaveLength(2);
  });
});
