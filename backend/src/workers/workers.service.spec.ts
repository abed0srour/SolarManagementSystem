import { WorkersService } from './workers.service';

/** A stand-in for the worker table that refuses a code already in use, as the database does. */
function store(codes: string[], taken: string[] = []) {
  const used = new Set([...codes, ...taken]);
  return {
    worker: {
      findMany: async () => codes.filter((c) => c.startsWith('W-')).map((code) => ({ code })),
      create: jest.fn(async ({ data }: any) => {
        if (used.has(data.code)) {
          // Someone else got there first; from now on their row can be seen.
          if (!codes.includes(data.code)) codes.push(data.code);
          throw Object.assign(new Error('duplicate'), { code: 'P2002' });
        }
        codes.push(data.code);
        used.add(data.code);
        return { id: 'w', ...data };
      }),
    },
  };
}

const add = async (prisma: ReturnType<typeof store>, code?: string) => {
  const service = new WorkersService(prisma as any, { log: jest.fn() } as any);
  return (await service.create('u1', { name: 'Ali', code })).code;
};

describe('worker codes', () => {
  it('starts at W-001', async () => {
    expect(await add(store([]))).toBe('W-001');
  });

  it('keeps counting past W-999, which sorts after W-1000 as text', async () => {
    expect(await add(store(['W-998', 'W-999', 'W-1000']))).toBe('W-1001');
  });

  it('ignores codes typed by hand that are not numbers', async () => {
    expect(await add(store(['W-002', 'W-ABC', 'W-5B', 'BOSS']))).toBe('W-003');
  });

  it('takes the next number when someone else got there first', async () => {
    expect(await add(store(['W-001'], ['W-002']))).toBe('W-003');
  });

  it('never changes a code typed by hand, and reports that it is taken', async () => {
    const prisma = store(['W-001']);
    await expect(add(prisma, 'W-001')).rejects.toThrow('duplicate');
    expect(prisma.worker.create).toHaveBeenCalledTimes(1);
  });
});
