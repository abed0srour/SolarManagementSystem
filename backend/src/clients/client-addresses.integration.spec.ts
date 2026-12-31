/**
 * Saving a client changes it and its addresses together, or not at all.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from '../common/tenant-context';
import { ClientsService } from './clients.service';

const run = pgAvailable ? describe : describe.skip;

run('saving a client with addresses', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let clients: ClientsService;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);
  const stored = () =>
    prisma.client.findUnique({ where: { id: 'ca-client' }, include: { addresses: { orderBy: { line1: 'asc' } } } });

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE addresses TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/addresses`;
    prisma = new PrismaService();
    clients = new ClientsService(prisma, { log: jest.fn() } as never, {} as never);
    await inStore(() =>
      prisma.client.create({
        data: { id: 'ca-client', name: 'Two places', addresses: { create: [{ line1: 'A street', city: 'Tyre' }, { line1: 'B street' }] } },
      }),
    );
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  it('leaves every address alone when none are sent', () =>
    inStore(async () => {
      await clients.update('u1', 'ca-client', { name: 'Renamed' } as never);
      const client = await stored();
      expect(client!.addresses.map((a) => [a.line1, a.city])).toEqual([['A street', 'Tyre'], ['B street', null]]);
    }));

  it('keeps the old name and addresses when an address cannot be saved', () =>
    inStore(async () => {
      await expect(clients.update('u1', 'ca-client', { name: 'Broken', addresses: [{ line1: null }] } as never)).rejects.toThrow();
      const client = await stored();
      expect(client!.name).toBe('Renamed');
      expect(client!.addresses).toHaveLength(2);
    }));
});
