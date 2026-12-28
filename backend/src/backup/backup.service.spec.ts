import { randomBytes } from 'crypto';
import { gunzipSync, gzipSync } from 'zlib';
import { runAsTenant } from '../common/tenant-context';
import { isEncryptedBackup } from './backup-crypto';
import { BackupService } from './backup.service';

const LATEST = 'backups/tenant-a/backup.json.gz';
const PREVIOUS = 'backups/tenant-a/backup.previous.json.gz';

/** A public blob store held in memory, and a database with nothing in it. */
function setup(initial: Record<string, Buffer> = {}) {
  const files = new Map(Object.entries(initial));
  const storage = {
    isBlob: true,
    get: async (k: string) => files.get(k) ?? null,
    put: async (k: string, body: Buffer) => {
      files.set(k, body);
      return { url: k, size: body.length, uploadedAt: new Date() };
    },
  };
  const table = { findMany: async () => [], create: async () => ({}), deleteMany: async () => ({}) };
  const prisma = new Proxy({}, { get: () => table });
  const service = new BackupService(prisma as any, { log: async () => {} } as any, {} as any, storage as any);
  return { service, files };
}

const asTenant = <T>(fn: () => Promise<T>) => runAsTenant('tenant-a', fn);

describe('BackupService stored archives', () => {
  const original = process.env.BACKUP_ENCRYPTION_KEY;
  beforeEach(() => {
    process.env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  });
  afterAll(() => {
    if (original === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = original;
  });

  it('stores an encrypted archive and downloads it readable', async () => {
    const { service, files } = setup();

    await asTenant(() => service.run('SCHEDULER'));

    expect(isEncryptedBackup(files.get(LATEST)!)).toBe(true);
    const downloaded = await asTenant(() => service.downloadBody());
    expect(JSON.parse(gunzipSync(downloaded).toString('utf8')).meta.version).toBe(1);
  });

  it('encrypts an old readable archive when rotating it', async () => {
    const legacy = gzipSync('{"legacy":true}');
    const { service, files } = setup({ [LATEST]: legacy });

    await asTenant(() => service.run('SCHEDULER'));

    expect(isEncryptedBackup(files.get(PREVIOUS)!)).toBe(true);
  });

  it('writes nothing to blob storage without a key', async () => {
    delete process.env.BACKUP_ENCRYPTION_KEY;
    const { service, files } = setup();

    await expect(asTenant(() => service.run('SCHEDULER'))).rejects.toThrow('BACKUP_ENCRYPTION_KEY');
    expect(files.size).toBe(0);
  });
});
