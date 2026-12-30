/**
 * A record cannot be linked to another store's record, however the id got there.
 */
import { ArgumentsHost } from '@nestjs/common';
import { Client } from 'pg';
import { OTHER_TENANT, pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { InstallationsService } from '../installations/installations.service';
import { PrismaService } from '../prisma/prisma.service';
import { HttpExceptionFilter } from './http-exception.filter';
import { runAsTenant } from './tenant-context';

const run = pgAvailable ? describe : describe.skip;

run('links between stores', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let admin: Client;
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);

  beforeAll(async () => {
    await cluster.start();
    const root = new Client(cluster.url('postgres'));
    await root.connect();
    await root.query('CREATE DATABASE links TEMPLATE tmpl');
    await root.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/links`;
    prisma = new PrismaService();
    admin = new Client(cluster.url('links'));
    await admin.connect();

    await inStore(() => prisma.client.create({ data: { id: 'own-client', name: 'Ours' } }));
    await runAsTenant(OTHER_TENANT, async () => {
      await prisma.client.create({ data: { id: 'their-client', name: 'Theirs' } });
      await prisma.category.create({ data: { id: 'their-cat', name: 'Theirs' } });
      await prisma.subCategory.create({ data: { id: 'their-sub', categoryId: 'their-cat', name: 'Theirs' } });
      await prisma.product.create({ data: { id: 'their-product', sku: 'T-1', name: 'Theirs', subCategoryId: 'their-sub', costPrice: 1, salePrice: 2 } });
    });
  }, 600_000);

  afterAll(async () => {
    await admin?.end();
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  const job = (id: string, clientId: string) =>
    prisma.serviceJob.create({ data: { id, number: id, clientId, createdById: 'u1' } });

  it('accepts a link inside the store', () =>
    inStore(async () => {
      await expect(job('job-own', 'own-client')).resolves.toMatchObject({ clientId: 'own-client' });
    }), 60_000);

  it('refuses another store\'s record on create, update and nested rows', () =>
    inStore(async () => {
      const crossed = /cross_store_link/;
      await expect(job('job-bad', 'their-client')).rejects.toThrow(crossed);

      await job('job-edit', 'own-client');
      await expect(prisma.serviceJob.update({ where: { id: 'job-edit' }, data: { clientId: 'their-client' } })).rejects.toThrow(crossed);

      await expect(
        prisma.quotation.create({
          data: {
            id: 'q-bad',
            number: 'q-bad',
            clientId: 'own-client',
            createdById: 'u1',
            items: { create: [{ productId: 'their-product', description: 'x', quantity: 1, unitPrice: 1, lineTotal: 1 }] },
          },
        }),
      ).rejects.toThrow(crossed);

      await expect(prisma.compatibilityLink.create({ data: { productId: 'p1', compatibleWithId: 'their-product' } })).rejects.toThrow(
        crossed,
      );
      expect(await prisma.serviceJob.count({ where: { clientId: 'their-client' } })).toBe(0);
      expect(await prisma.quotation.count({ where: { id: 'q-bad' } })).toBe(0);
    }), 60_000);

  it('lets an installation move to another client of the same store', () =>
    inStore(async () => {
      await prisma.client.create({ data: { id: 'own-client-2', name: 'Ours too' } });
      await prisma.installation.create({ data: { id: 'inst-1', number: 'inst-1', clientId: 'own-client', createdById: 'u1' } });
      const service = new InstallationsService(prisma, { log: jest.fn() } as any, {} as any);
      await expect(service.update('u1', 'inst-1', { clientId: 'own-client-2' } as any)).resolves.toMatchObject({ clientId: 'own-client-2' });
      await expect(service.update('u1', 'inst-1', { clientId: 'their-client' } as any)).rejects.toThrow(/cross_store_link/);
    }), 60_000);

  it('answers with a message a person can read', () =>
    inStore(async () => {
      const error = await job('job-msg', 'their-client').then(
        () => null,
        (e: unknown) => e,
      );
      const sent: { status?: number; body?: any } = {};
      const response = {
        status(code: number) {
          sent.status = code;
          return { json: (body: unknown) => (sent.body = body) };
        },
      };
      const host = { switchToHttp: () => ({ getResponse: () => response, getRequest: () => ({ url: '/x', method: 'POST' }) }) };
      new HttpExceptionFilter().catch(error, host as unknown as ArgumentsHost);
      expect(sent.status).toBe(400);
      expect(sent.body.message).toBe('A linked record was not found in your store');
    }), 60_000);

  it('covers every link between store tables', async () => {
    const missing = await admin.query(`
      SELECT c.conrelid::regclass::text || '.' || a.attname AS link
        FROM pg_constraint c
        JOIN pg_class p ON p.oid = c.confrelid
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace AND p.relname <> 'User'
         AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.conrelid AND x.attname = 'tenantId' AND NOT x.attisdropped)
         AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.confrelid AND x.attname = 'tenantId' AND NOT x.attisdropped)
         AND NOT EXISTS (
           SELECT 1 FROM pg_trigger t
            WHERE t.tgrelid = c.conrelid AND t.tgname = 'same_store'
              AND position(convert_to(a.attname, 'UTF8') || '\\x00'::bytea || convert_to(p.relname, 'UTF8') IN t.tgargs) > 0
         )`);
    expect(missing.rows).toEqual([]);
  });
});
