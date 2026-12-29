/**
 * Blob mode, against a stand-in for the Blob API on this machine. Runs the real
 * @vercel/blob client, so a package upgrade that changes what it asks for or
 * what it returns shows up here rather than in the backups.
 */
import { createServer, IncomingMessage, Server } from 'http';
import { AddressInfo } from 'net';
import { StorageService } from './storage';

interface Stored {
  body: Buffer;
  headers: IncomingMessage['headers'];
}

describe('StorageService (blob store)', () => {
  const objects = new Map<string, Stored>();
  const saved = { ...process.env };
  let server: Server;
  let base: string;
  let storage: StorageService;

  const describeObject = (key: string) => ({
    url: `${base}/files/${key}`,
    downloadUrl: `${base}/files/${key}?download=1`,
    pathname: key,
    size: objects.get(key)!.body.length,
    uploadedAt: new Date().toISOString(),
    contentType: 'application/octet-stream',
    contentDisposition: 'inline',
    cacheControl: 'public',
    etag: '"1"',
  });
  const keyOf = (fileUrl: string) => (fileUrl.includes('/files/') ? fileUrl.split('/files/')[1].split('?')[0] : fileUrl);

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url!, base);
        const body = Buffer.concat(chunks);
        const send = (status: number, value: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(value));
        };
        const missing = () => send(404, { error: { code: 'not_found', message: 'not found' } });

        if (url.pathname.startsWith('/files/')) {
          const found = objects.get(url.pathname.slice('/files/'.length));
          if (!found) return missing();
          res.writeHead(200);
          return res.end(found.body);
        }
        if (req.method === 'PUT') {
          const key = url.searchParams.get('pathname')!;
          objects.set(key, { body, headers: req.headers });
          return send(200, describeObject(key));
        }
        if (req.method === 'POST' && url.pathname.endsWith('/delete')) {
          for (const u of JSON.parse(body.toString()).urls as string[]) objects.delete(keyOf(u));
          return send(200, {});
        }
        const wanted = url.searchParams.get('url');
        if (wanted) return objects.has(keyOf(wanted)) ? send(200, describeObject(keyOf(wanted))) : missing();
        const prefix = url.searchParams.get('prefix') ?? '';
        return send(200, { blobs: [...objects.keys()].filter((k) => k.startsWith(prefix)).map(describeObject), hasMore: false });
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.VERCEL_BLOB_API_URL = `${base}/api`;
    process.env.VERCEL_BLOB_RETRIES = '0';
    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_teststore_secret';
    storage = new StorageService();
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    process.env = saved;
  });

  beforeEach(() => objects.clear());

  it('saves a public file under the exact name, overwriting what was there', async () => {
    await storage.put('backups/s/latest.gz', Buffer.from('first'), 'application/gzip');
    const stored = await storage.put('backups/s/latest.gz', Buffer.from('second'), 'application/gzip');
    expect(stored).toMatchObject({ url: `${base}/files/backups/s/latest.gz`, size: 6 });
    expect([...objects.keys()]).toEqual(['backups/s/latest.gz']);
    expect(objects.get('backups/s/latest.gz')!.headers).toMatchObject({
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-vercel-blob-access': 'public',
      'x-content-type': 'application/gzip',
    });
  });

  it('reads back, reports size and copies', async () => {
    const body = Buffer.from([0, 1, 2, 250, 251, 252]);
    await storage.put('uploads/a.bin', body);
    expect(await storage.get('uploads/a.bin')).toEqual(body);
    expect(await storage.stat('uploads/a.bin')).toMatchObject({ size: 6, uploadedAt: expect.any(Date) });
    expect(await storage.copy('uploads/a.bin', 'uploads/b.bin')).toBe(true);
    expect(await storage.get('uploads/b.bin')).toEqual(body);
  });

  it('answers null for a missing file, and deletes', async () => {
    expect(await storage.get('uploads/none')).toBeNull();
    expect(await storage.stat('uploads/none')).toBeNull();
    await storage.put('uploads/gone', Buffer.from('x'));
    await storage.delete('uploads/gone');
    await storage.delete('uploads/gone');
    expect(await storage.stat('uploads/gone')).toBeNull();
  });
});
