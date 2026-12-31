/**
 * Records left by the platform, the email of a deleted account, and document numbers.
 */
import { Client } from 'pg';
import { pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant, runWithTenantContext } from './tenant-context';
import { AuditService } from './audit.service';
import { releaseEmail } from './release-email';
import { SettingsService } from '../settings/settings.service';

const run = pgAvailable ? describe : describe.skip;

run('accounts and settings', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let audit: AuditService;

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE accounts TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/accounts`;
    prisma = new PrismaService();
    audit = new AuditService(prisma);
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  it('records an action that belongs to no store', () =>
    runWithTenantContext(async () => {
      await audit.log('u1', 'SUSPEND', 'Tenant', TENANT, {});
      const rows = await runAsTenant(TENANT, () =>
        prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "AuditLog" WHERE action = 'SUSPEND'`),
      );
      expect(rows[0].n).toBe(1);
    }), 60_000);

  it('frees the email of a deleted account only', () =>
    runAsTenant(TENANT, async () => {
      await releaseEmail(prisma, 'A@example.test');
      expect((await prisma.user.findUnique({ where: { id: 'u1' } }))!.email).toBe('a@example.test');
      await prisma.user.update({ where: { id: 'u1' }, data: { deletedAt: new Date() } });
      await releaseEmail(prisma, 'A@example.test');
      expect((await prisma.user.findUnique({ where: { id: 'u1' } }))!.email).toBe('deleted+u1@deleted.invalid');
    }), 60_000);

  it('does not give out a document number twice', () =>
    runAsTenant(TENANT, async () => {
      const settings = new SettingsService(prisma, audit);
      const seq = await prisma.numberSequence.upsert({
        where: { tenantId_entity: { tenantId: TENANT, entity: 'INVOICE' } },
        create: { entity: 'INVOICE', prefix: 'INV', nextNumber: 20 },
        update: { nextNumber: 20 },
      });
      await expect(settings.updateSequence('u1', seq.id, { nextNumber: 5 })).rejects.toThrow('cannot go below');
    }), 60_000);
});
