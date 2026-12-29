/**
 * A restore erases the store first, so whatever goes wrong must leave the data
 * as it was, and a restore that succeeds must be reversible.
 */
import JSZip from 'jszip';
import { Client } from 'pg';
import { gunzipSync, gzipSync } from 'zlib';
import { OTHER_TENANT, pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant } from '../common/tenant-context';
import { AuditService } from '../common/audit.service';
import { BackupService } from './backup.service';

const run = pgAvailable ? describe : describe.skip;

const LATEST = `backups/${TENANT}/backup.json.gz`;
const UNDO = `backups/${TENANT}/backup.before-restore.json.gz`;
const PENDING = `backups/${TENANT}/backup.before-restore.pending.json.gz`;

run('restoring a backup', () => {
  const cluster = new TestCluster();
  const saved = { url: process.env.DATABASE_URL, key: process.env.BACKUP_ENCRYPTION_KEY };
  const files = new Map<string, Buffer>();
  let refuseWrites = false;
  let prisma: PrismaService;
  let backup: BackupService;
  /** A good backup of the seeded store, taken once. */
  let good: Buffer;

  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);
  const restore = (body: Buffer) => inStore(() => backup.restoreFromBuffer('u1', body));
  const unzip = (body: Buffer) => JSON.parse(gunzipSync(body).toString('utf8'));

  /** The good backup with one change made to its tables. */
  const altered = (change: (data: Record<string, any[]>) => void) => {
    const file = unzip(good);
    change(file.data);
    return gzipSync(JSON.stringify(file));
  };

  const counts = () =>
    inStore(async () => ({
      products: await prisma.product.count(),
      clients: await prisma.client.count(),
      orders: await prisma.salesOrder.count(),
      items: await prisma.salesOrderItem.count(),
      auditRows: await prisma.auditLog.count({ where: { entity: 'Product' } }),
    }));

  const links = () =>
    inStore(async () => ({
      part: (await prisma.salesOrderItem.findUnique({ where: { id: 'a-part' } }))?.parentItemId,
      variant: (await prisma.product.findUnique({ where: { id: 'a-variant' } }))?.parentProductId,
    }));

  const SEEDED = { products: 3, clients: 1, orders: 1, items: 2, auditRows: 1 };

  beforeAll(async () => {
    delete process.env.BACKUP_ENCRYPTION_KEY;
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE restoring TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/restoring`;
    prisma = new PrismaService();

    const storage = {
      isBlob: false,
      get: async (k: string) => files.get(k) ?? null,
      stat: async (k: string) => (files.has(k) ? {} : null),
      put: async (k: string, body: Buffer) => {
        if (refuseWrites) throw new Error('storage is down');
        files.set(k, body);
        return { url: k, size: body.length, uploadedAt: new Date() };
      },
    };
    backup = new BackupService(prisma, new AuditService(prisma), {} as never, storage as never);

    await inStore(async () => {
      const { subCategoryId } = (await prisma.product.findUnique({ where: { id: 'p1' } }))!;
      const product = { subCategoryId, costPrice: 10, salePrice: 50 };
      // The child sorts ahead of its parent by id, which is the order a backup lists them in.
      await prisma.product.create({ data: { ...product, id: 'z-parent', sku: 'Z', name: 'Kit' } });
      await prisma.product.create({ data: { ...product, id: 'a-variant', sku: 'A', name: 'Kit, blue', parentProductId: 'z-parent' } });
      await prisma.client.create({ data: { id: 'rs-client', name: 'Restore client' } });
      await prisma.salesOrder.create({
        data: { id: 'rs-order', number: 'SO-1', clientId: 'rs-client', warehouseId: 'w1', total: 100, createdById: 'u1' },
      });
      const line = { salesOrderId: 'rs-order', quantity: 1, unitPrice: 50, lineTotal: 50 };
      await prisma.salesOrderItem.create({ data: { ...line, id: 'z-bundle', productId: 'z-parent', isComposite: true } });
      await prisma.salesOrderItem.create({ data: { ...line, id: 'a-part', productId: 'p1', parentItemId: 'z-bundle' } });
      // An empty JSON column, as much of the real activity log has.
      await prisma.auditLog.create({ data: { userId: 'u1', action: 'CREATE', entity: 'Product' } });
      await prisma.setting.create({ data: { key: 'company', value: { name: 'Alpha' } } });
    });
    await runAsTenant(OTHER_TENANT, async () => {
      await prisma.client.create({ data: { id: 'other-client', name: 'Someone else' } });
    });

    await inStore(() => backup.run('SCHEDULER'));
    good = files.get(LATEST)!;
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved.url;
    if (saved.key !== undefined) process.env.BACKUP_ENCRYPTION_KEY = saved.key;
  });

  beforeEach(() => {
    files.delete(UNDO);
    files.delete(PENDING);
    refuseWrites = false;
  });

  it('brings everything back, keeping bundle parts and variants linked', async () => {
    const result = await restore(good);

    expect(result.skippedRows).toBe(0);
    expect(await counts()).toEqual(SEEDED);
    expect(await links()).toEqual({ part: 'z-bundle', variant: 'z-parent' });
  });

  const unchanged = async (body: Buffer, message: RegExp) => {
    await expect(restore(body)).rejects.toThrow(message);
    expect(await counts()).toEqual(SEEDED);
    expect(await links()).toEqual({ part: 'z-bundle', variant: 'z-parent' });
    expect(files.has(UNDO)).toBe(false);
  };

  it('changes nothing for a file with no rows', async () => {
    await unchanged(altered((data) => Object.keys(data).forEach((t) => (data[t] = []))), /no rows/);
  });

  it('refuses a partial export before saving or deleting anything', async () => {
    const zip = new JSZip();
    zip.file('Client.csv', 'id,name\r\nx,Only clients\r\n');
    await unchanged(await zip.generateAsync({ type: 'nodebuffer' }), /not a complete backup/);
    expect(files.has(PENDING)).toBe(false);
  });

  it('cancels when a whole table cannot be matched', async () => {
    await unchanged(
      altered((data) => data.SalesOrder.forEach((o) => (o.clientId = 'nobody'))),
      /none of the 1 SalesOrder/,
    );
  });

  it('cancels when the database refuses a row another store holds', async () => {
    await unchanged(
      altered((data) => data.Client.push({ ...data.Client[0], id: 'other-client' })),
      /refused 1 Client/,
    );
  });

  it('cancels when the database fails partway through', async () => {
    await unchanged(altered((data) => (data.SalesOrder[0].status = 'NOT_A_STATUS')), /rolled back/);
  });

  it('does not start without a safety copy', async () => {
    refuseWrites = true;
    await unchanged(good, /safety copy/);
  });

  it('reports rows it had to leave out', async () => {
    const result = await restore(
      altered((data) => data.SalesOrderItem.push({ ...data.SalesOrderItem[0], id: 'orphan', salesOrderId: 'gone' })),
    );

    expect(result.skippedRows).toBe(1);
    expect(await counts()).toEqual(SEEDED);
  });

  it('undoes a restore that took away newer work', async () => {
    await inStore(() => prisma.client.create({ data: { id: 'newer', name: 'Added after the backup' } }));
    await restore(good);
    expect((await counts()).clients).toBe(1);
    expect((await inStore(() => backup.status())).hasUndo).toBe(true);

    await inStore(() => backup.undoRestore('u1'));
    expect((await counts()).clients).toBe(2);

    await inStore(() => prisma.client.delete({ where: { id: 'newer' } }));
  });

  it('leaves the other store alone', async () => {
    await restore(good);
    expect(await runAsTenant(OTHER_TENANT, () => prisma.client.count())).toBe(1);
  });

  it('handles a store-sized restore well inside the 60 second server limit', async () => {
    const big = altered((data) => {
      data.Client = Array.from({ length: 6000 }, (_, i) => ({ ...data.Client[0], id: i ? `bulk-${i}` : 'rs-client' }));
    });
    const started = Date.now();
    await restore(big);
    const ms = Date.now() - started;

    expect((await counts()).clients).toBe(6000);
    process.stdout.write(`6000-row restore took ${ms} ms\n`);
    expect(ms).toBeLessThan(30_000);
  }, 60_000);
});
