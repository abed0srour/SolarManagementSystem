/** The whole API as it starts on the public host: what a stranger can reach. */
import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'net';
import { Client } from 'pg';
import { pgAvailable, TestCluster } from './sync/core/test-harness';

const run = pgAvailable ? describe : describe.skip;
jest.setTimeout(120_000);

run('hosted API', () => {
  const cluster = new TestCluster();
  const saved = { ...process.env };
  let app: INestApplication;
  let url: string;

  const start = async () => {
    // Imported late: the app reads its settings as it is built.
    const { createApp } = await import('./bootstrap');
    const built = await createApp();
    await built.listen(0, '127.0.0.1');
    return { built, url: `http://127.0.0.1:${(built.getHttpServer().address() as AddressInfo).port}` };
  };

  beforeAll(async () => {
    await cluster.start();
    const admin = new Client(cluster.url('postgres'));
    await admin.connect();
    await admin.query('CREATE DATABASE hosted TEMPLATE tmpl');
    await admin.end();
    process.env.DATABASE_URL = process.env.DIRECT_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/hosted`;
    process.env.VERCEL = '1';
    process.env.SUPABASE_JWT_SECRET = 'test-secret-of-at-least-32-characters';
    delete process.env.CORS_ORIGINS;
    ({ built: app, url } = await start());
  });
  afterAll(async () => {
    await app?.close();
    await cluster.stop();
    process.env = saved;
  });

  const allowedOrigin = async (base: string, origin: string) =>
    (await fetch(`${base}/api/suppliers`, { headers: { origin } })).headers.get('access-control-allow-origin');

  it('does not publish the route list', async () => {
    expect((await fetch(`${url}/api/docs`)).status).toBe(404);
    expect((await fetch(`${url}/api/docs-json`)).status).toBe(404);
  });

  it('allows no other website when CORS_ORIGINS is missing', async () => {
    expect(await allowedOrigin(url, 'https://evil.example')).toBeNull();
  });

  it('allows the listed website only', async () => {
    process.env.CORS_ORIGINS = 'https://shop.example';
    const listed = await start();
    try {
      expect(await allowedOrigin(listed.url, 'https://shop.example')).toBe('https://shop.example');
      expect(await allowedOrigin(listed.url, 'https://evil.example')).toBeNull();
    } finally {
      await listed.built.close();
    }
  });

  it('checks the sign-in before counting a request, so the count can be per user', async () => {
    const refused = await fetch(`${url}/api/suppliers`);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('x-ratelimit-limit')).toBeNull();
    // A route that needs no sign-in is still counted.
    expect((await fetch(`${url}/api/cron/daily`)).headers.get('x-ratelimit-limit')).toBe('300');
  });
});
