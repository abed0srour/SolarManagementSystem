import { Body, Controller, INestApplication, Module, Post } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { AddressInfo } from 'net';
import type { Pool } from 'pg';
import { JwtAuthGuard } from '../../auth/jwt.guard';
import { PermissionsGuard } from '../../auth/permissions.guard';
import { Public } from '../../auth/public.decorator';
import { SupabaseTokenService } from '../../auth/supabase-token.service';
import { AccountStatusService } from '../../auth/account-status.service';
import { tenantContextMiddleware } from '../../common/tenant-context.middleware';
import { ResponseInterceptor } from '../../common/response.interceptor';
import { useSyncBodyLimit } from '../sync-body-limit';
import { pruneFeed } from './feed';
import { SyncController } from '../sync.controller';
import { SyncService } from '../sync.service';
import { wireChanges, createAndReceivePo, OTHER_TENANT, pgAvailable, TENANT, TestCluster } from './test-harness';

/**
 * Sync over real HTTP: two Nest apps (the "website" and the "desktop") with the
 * production guards, global prefix and response envelope, talking through
 * fetch to each other and to real Postgres 17 databases. Only the JWT
 * signature check is replaced: tokens here are base64 claims.
 */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(120_000);

const cluster = new TestCluster();
let cloud: Pool;
let local: Pool;
let cloudApp: INestApplication;
let desktopApp: INestApplication;
let cloudUrl: string;
let desktopUrl: string;

const token = (claims: Record<string, unknown>) => 'Bearer ' + Buffer.from(JSON.stringify({ sub: 'u1', exp: 9_999_999_999, ...claims })).toString('base64');
const ADMIN = token({ role: 'tenant_admin', app_role: 'ADMIN', tenant_id: TENANT });
const STAFF = token({ role: 'staff', app_role: 'STAFF', tenant_id: TENANT });
const OTHER_ADMIN = token({ role: 'tenant_admin', app_role: 'ADMIN', tenant_id: OTHER_TENANT });
const SUPER = token({ role: 'super_admin', app_role: 'SUPER_ADMIN', tenant_id: null });

const fakeTokens = {
  verify: async (t: string) => JSON.parse(Buffer.from(t, 'base64').toString('utf8')),
};

/** A route outside /sync, to show the raised limit does not reach the rest of the API. */
@Controller('echo')
class EchoController {
  @Public()
  @Post()
  echo(@Body() body: unknown) {
    return body;
  }
}

@Module({
  controllers: [SyncController, EchoController],
  providers: [
    SyncService,
    { provide: SupabaseTokenService, useValue: fakeTokens },
    { provide: AccountStatusService, useValue: { refresh: async (c: unknown) => c } },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
})
class TestSyncModule {}

async function boot(): Promise<{ app: INestApplication; url: string }> {
  const app = await NestFactory.create(TestSyncModule, { logger: false });
  app.use(tenantContextMiddleware);
  app.setGlobalPrefix('api');
  useSyncBodyLimit(app);
  app.useGlobalInterceptors(new ResponseInterceptor());
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  return { app, url: `http://127.0.0.1:${port}` };
}

const dsn = (name: string) => `postgres://postgres@127.0.0.1:${cluster.port}/${name}`;

async function call(base: string, method: 'GET' | 'POST', path: string, auth?: string, body?: unknown) {
  const res = await fetch(`${base}/api/sync/${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

const count = async (db: Pool, sql: string) => Number((await db.query(sql)).rows[0].n);

d('offline sync over HTTP', () => {
  beforeAll(async () => {
    await cluster.start();
  }, 240_000);
  afterAll(async () => {
    await cluster.stop();
  });

  beforeEach(async () => {
    const p = await cluster.pair();
    cloud = p.cloud;
    local = p.local;
    cloud.on('error', () => undefined);
    local.on('error', () => undefined);
    process.env.SYNC_CLOUD_ENABLED = '1';
    process.env.DESKTOP_MODE = '1';
    process.env.SYNC_CLOUD_DATABASE_URL = dsn(p.cloudName);
    process.env.DATABASE_URL = dsn(p.localName);
    ({ app: cloudApp, url: cloudUrl } = await boot());
    ({ app: desktopApp, url: desktopUrl } = await boot());
    process.env.SYNC_CLOUD_URL = cloudUrl;
  });

  afterEach(async () => {
    await cloudApp.close();
    await desktopApp.close();
    await cloud.end();
    await local.end();
    delete process.env.SYNC_CLOUD_ENABLED;
    delete process.env.DESKTOP_MODE;
  });

  it('answers 404 on the cloud endpoints unless SYNC_CLOUD_ENABLED=1, and on the desktop ones unless DESKTOP_MODE=1', async () => {
    delete process.env.SYNC_CLOUD_ENABLED;
    expect((await call(cloudUrl, 'GET', 'schema', ADMIN)).status).toBe(404);
    expect((await call(cloudUrl, 'POST', 'push', ADMIN, { id: 'x', changes: [] })).status).toBe(404);
    process.env.SYNC_CLOUD_ENABLED = '1';
    delete process.env.DESKTOP_MODE;
    expect((await call(desktopUrl, 'GET', 'status', ADMIN)).status).toBe(404);
    expect((await call(desktopUrl, 'POST', 'run', ADMIN)).status).toBe(404);
  });

  it('refuses a missing token, a store staff account and the super admin; accepts a tenant admin', async () => {
    expect((await call(cloudUrl, 'GET', 'schema')).status).toBe(401);
    expect((await call(cloudUrl, 'GET', 'schema', STAFF)).status).toBe(403); // GET needs settings.read: STAFF has none
    expect((await call(cloudUrl, 'POST', 'push', STAFF, { id: 'x', changes: [] })).status).toBe(403);
    expect((await call(cloudUrl, 'GET', 'schema', SUPER)).status).toBe(403);
    const ok = await call(cloudUrl, 'GET', 'schema', ADMIN);
    expect(ok.status).toBe(200);
    expect(ok.json.success).toBe(true);
    expect(ok.json.data.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('pushes a received purchase order from the desktop to the cloud through /sync/run', async () => {
    await createAndReceivePo(local, 1, 10, 111, true);
    const status = await call(desktopUrl, 'GET', 'status', ADMIN);
    expect(status.json.data).toMatchObject({ desktop: true, pending: expect.any(Number), parked: 0 });
    expect(status.json.data.pending).toBeGreaterThan(0);

    const run = await call(desktopUrl, 'POST', 'run', ADMIN);
    expect(run.status).toBe(201);
    expect(run.json.data).toMatchObject({ status: 'OK', batches: 1 });

    expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder" WHERE "id" = 'po1'`)).toBe(1);
    expect(await count(cloud, `SELECT count(*) n FROM "GoodsReceipt" WHERE "id" = 'gr1'`)).toBe(1);
    expect((await cloud.query(`SELECT "quantity"::text q FROM "StockLevel" WHERE "productId" = 'p1'`)).rows[0].q).toBe('10.000');
    expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE "status" <> 'SENT'`)).toBe(0);

    const again = await call(desktopUrl, 'POST', 'run', ADMIN);
    expect(again.json.data).toEqual({ status: 'NOTHING' });
  });

  it('accepts a large upload in one batch, and still has a ceiling', async () => {
    // One transaction, so one batch: far more than the 100 KB that used to be the limit.
    await local.query(
      `INSERT INTO "Category" ("id","name","tenantId") SELECT 'big_' || g, 'Category ' || g || repeat('x', 500), '${TENANT}' FROM generate_series(1, 1500) g`,
    );
    expect(Buffer.byteLength(JSON.stringify(await wireChanges(local)))).toBeGreaterThan(1_000_000);

    const run = await call(desktopUrl, 'POST', 'run', ADMIN);
    expect(run.json.data).toMatchObject({ status: 'OK', batches: 1 });
    expect(await count(cloud, `SELECT count(*) n FROM "Category" WHERE "id" LIKE 'big\\_%'`)).toBe(1500);

    const tooBig = { id: 'x', changes: [], pad: 'x'.repeat(21 * 1024 * 1024) };
    expect((await call(cloudUrl, 'POST', 'push', ADMIN, tooBig)).status).toBe(413);

    // Outside /sync, JSON is still parsed and still capped at the default.
    const echo = (body: unknown) => fetch(`${cloudUrl}/api/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const small = await echo({ hello: 'world' });
    expect((await small.json()).data).toEqual({ hello: 'world' });
    expect((await echo({ pad: 'x'.repeat(200_000) })).status).toBe(413);
  });

  it('does not send a batch twice when the cloud applied it but the acknowledgement was lost', async () => {
    await createAndReceivePo(local, 1, 10, 111);
    // Push the batch by hand, as if the reply to the desktop never arrived.
    await local.query(`INSERT INTO "SyncState" ("key","value") VALUES ('deviceId','dev-lost-ack')`);
    const first = await local.query(`SELECT min("seq")::int s FROM "SyncChange"`);
    const rows = await wireChanges(local);
    const fp = (await call(cloudUrl, 'GET', 'schema', ADMIN)).json.data.fingerprint;
    const push = await call(cloudUrl, 'POST', 'push', ADMIN, {
      id: `dev-lost-ack:${first.rows[0].s}`,
      deviceId: 'dev-lost-ack',
      schemaFingerprint: fp,
      changes: rows,
    });
    expect(push.json.data.status).toBe('APPLIED');

    const run = await call(desktopUrl, 'POST', 'run', ADMIN);
    expect(run.json.data.status).toBe('OK');
    expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(1);
    expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(1);
    expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE "status" <> 'SENT'`)).toBe(0);
  });

  it('tells the PC over HTTP that the history it needs is gone, and offers a fresh copy', async () => {
    expect((await call(desktopUrl, 'POST', 'bootstrap', ADMIN)).json.data.status).toBe('OK');
    await cloud.query(`UPDATE "Product" SET "name" = 'Missed' WHERE id='p1'`);
    await cloud.query(`UPDATE "SyncFeed" SET "createdAt" = now() - interval '91 days'`);
    expect(await pruneFeed(cloud)).toBeGreaterThan(0);

    expect((await call(desktopUrl, 'POST', 'pull', ADMIN)).json.data).toEqual({ status: 'EXPIRED' });
    expect((await call(desktopUrl, 'GET', 'status', ADMIN)).json.data).toMatchObject({ snapshotComplete: false, expired: true });
    expect((await call(desktopUrl, 'POST', 'bootstrap', ADMIN)).json.data.status).toBe('OK');
    expect((await call(desktopUrl, 'GET', 'status', ADMIN)).json.data).toMatchObject({ snapshotComplete: true, expired: false });
  });

  it('refuses to push when the schemas differ, and sends nothing', async () => {
    await createAndReceivePo(local, 1);
    await cloud.query(`ALTER TABLE "Supplier" ADD COLUMN "extra" text`);
    const run = await call(desktopUrl, 'POST', 'run', ADMIN);
    expect(run.json.data.status).toBe('SCHEMA_MISMATCH');
    expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(0);
    expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE "status" = 'PENDING'`)).toBeGreaterThan(0);
  });

  it("will not write another store's data: a token for one tenant cannot push another tenant's rows", async () => {
    await createAndReceivePo(local, 1);
    const run = await call(desktopUrl, 'POST', 'run', OTHER_ADMIN);
    // Stopped on the computer itself: it already holds another store's work.
    expect(run.status).toBe(403);
    expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(0);
    expect(await count(cloud, `SELECT count(*) n FROM "StockLevel"`)).toBe(0);
  });

  it('reports OFFLINE, keeping every change pending, when the cloud cannot be reached', async () => {
    await createAndReceivePo(local, 1);
    await cloudApp.close();
    const run = await call(desktopUrl, 'POST', 'run', ADMIN);
    expect(run.json.data.status).toBe('OFFLINE');
    expect(await count(local, `SELECT count(*) n FROM "SyncChange" WHERE "status" = 'PENDING'`)).toBeGreaterThan(0);
    // Back online: a new cloud app on the same port is not needed, a fresh one on a new port is.
    ({ app: cloudApp, url: cloudUrl } = await boot());
    process.env.SYNC_CLOUD_URL = cloudUrl;
    const again = await call(desktopUrl, 'POST', 'run', ADMIN);
    expect(again.json.data.status).toBe('OK');
    expect(await count(cloud, `SELECT count(*) n FROM "PurchaseOrder"`)).toBe(1);
  });

  it('snapshot, feed and rows over HTTP: auth, tenant isolation, then bootstrap and pull through the desktop endpoints', async () => {
    expect((await call(cloudUrl, 'POST', 'feed', undefined, { cursor: '1' })).status).toBe(401);
    expect((await call(cloudUrl, 'POST', 'feed', STAFF, { cursor: '1' })).status).toBe(403);
    expect((await call(cloudUrl, 'POST', 'feed', ADMIN, { cursor: 'abc' })).status).toBe(400);
    // Credentials and sessions never leave the cloud, even when asked for by name.
    expect((await call(cloudUrl, 'POST', 'rows', ADMIN, { items: [{ table: 'RefreshToken', ids: ['x'] }] })).status).toBe(400);
    const raw = (auth?: string) => fetch(`${cloudUrl}/api/sync/snapshot`, { headers: auth ? { authorization: auth } : {} });
    expect((await raw()).status).toBe(401);
    expect((await raw(STAFF)).status).toBe(403);
    expect((await raw(SUPER)).status).toBe(403);

    // The stream is raw NDJSON (no envelope) and holds only the caller's own store.
    const own = await raw(ADMIN);
    expect(own.status).toBe(200);
    expect(own.headers.get('content-type')).toContain('application/x-ndjson');
    const recs = (await own.text()).trim().split('\n').map((l) => JSON.parse(l));
    expect(recs[0]).toMatchObject({ t: 'begin', tenantId: TENANT });
    expect(recs[recs.length - 1].t).toBe('end');
    const ownRows = recs.filter((r) => r.t === 'chunk').flatMap((r) => r.rows) as Array<Record<string, unknown>>;
    expect(ownRows.length).toBeGreaterThan(0);
    expect(ownRows.every((r) => r.tenantId === TENANT || r.slug === 'alpha')).toBe(true);
    const other = (await (await raw(OTHER_ADMIN)).text()).trim().split('\n').map((l) => JSON.parse(l));
    expect(other[0]).toMatchObject({ tenantId: OTHER_TENANT });
    const otherRows = other.filter((r) => r.t === 'chunk').flatMap((r) => r.rows) as Array<Record<string, unknown>>;
    expect(otherRows.some((r) => r.tenantId === TENANT)).toBe(false);

    // The desktop endpoints, end to end.
    expect((await call(desktopUrl, 'POST', 'bootstrap', ADMIN)).json.data).toMatchObject({ status: 'OK' });
    expect((await call(desktopUrl, 'GET', 'status', ADMIN)).json.data).toMatchObject({ snapshotComplete: true, deferred: 0 });
    await cloud.query(`INSERT INTO "Category" ("id","name","tenantId") VALUES ('online_cat','Online','${TENANT}')`);
    expect((await call(desktopUrl, 'POST', 'pull', ADMIN)).json.data).toMatchObject({ status: 'OK', applied: 1, deferred: 0 });
    expect(await count(local, `SELECT count(*) n FROM "Category" WHERE "id" = 'online_cat'`)).toBe(1);
    expect((await call(desktopUrl, 'POST', 'pull', ADMIN)).json.data).toMatchObject({ status: 'OK', applied: 0 });
  });

  it('auto-sync over HTTP: a burst of triggers becomes one cycle, overlapping manual syncs never double-send, and the status shows it', async () => {
    process.env.SYNC_DEBOUNCE_MS = '60';
    process.env.SYNC_MAX_WAIT_MS = '300';
    try {
      expect((await call(desktopUrl, 'POST', 'bootstrap', ADMIN)).json.data).toMatchObject({ status: 'OK' });
      await local.query(`UPDATE "Category" SET "name" = 'Edited offline' WHERE "id" = 'c1'`);
      expect((await call(desktopUrl, 'GET', 'status', ADMIN)).json.data).toMatchObject({ pending: 1, conflicts: 0, auto: { state: 'idle' } });

      // The connection flaps: twenty "back online" signals in a row.
      const answers = await Promise.all(Array.from({ length: 20 }, () => call(desktopUrl, 'POST', 'auto', ADMIN)));
      expect(answers.every((a) => a.status === 201 && ['waiting', 'syncing', 'idle'].includes(a.json.data.state))).toBe(true);
      for (let i = 0; i < 100; i++) {
        const s = (await call(desktopUrl, 'GET', 'status', ADMIN)).json.data;
        if (s.pending === 0 && s.auto.state === 'idle' && s.auto.outcome === 'OK') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const done = (await call(desktopUrl, 'GET', 'status', ADMIN)).json.data;
      expect(done).toMatchObject({ pending: 0, parked: 0, conflicts: 0, auto: { state: 'idle', outcome: 'OK', error: null } });
      expect((await cloud.query(`SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).rows[0].name).toBe('Edited offline');
      expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(1); // sent once, not twenty times

      // Manual Sync pressed several times at once while another change is waiting: still sent exactly once.
      await local.query(`UPDATE "Category" SET "name" = 'Edited again' WHERE "id" = 'c1'`);
      const runs = await Promise.all(Array.from({ length: 6 }, () => call(desktopUrl, 'POST', 'run', ADMIN)));
      expect(runs.every((r) => r.status === 201)).toBe(true);
      expect(await count(cloud, `SELECT count(*) n FROM "SyncAppliedBatch"`)).toBe(2);
      expect((await cloud.query(`SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).rows[0].name).toBe('Edited again');

      // Same guards as every other sync endpoint.
      expect((await call(desktopUrl, 'POST', 'auto')).status).toBe(401);
      expect((await call(desktopUrl, 'POST', 'auto', STAFF)).status).toBe(403);
      delete process.env.DESKTOP_MODE;
      expect((await call(desktopUrl, 'POST', 'auto', ADMIN)).status).toBe(404);
    } finally {
      process.env.DESKTOP_MODE = '1';
      delete process.env.SYNC_DEBOUNCE_MS;
      delete process.env.SYNC_MAX_WAIT_MS;
    }
  });

  it('conflict endpoints: list with a field diff, Retry, Keep cloud, and the same guards as the rest of /sync', async () => {
    expect((await call(desktopUrl, 'POST', 'bootstrap', ADMIN)).json.data).toMatchObject({ status: 'OK' });
    await local.query(`UPDATE "Category" SET "name" = 'Desktop name' WHERE "id" = 'c1'`);
    await cloud.query(`UPDATE "Category" SET "name" = 'Cloud name' WHERE "id" = 'c1'`);
    expect((await call(desktopUrl, 'POST', 'run', ADMIN)).json.data).toMatchObject({ status: 'PARKED' });
    expect((await call(desktopUrl, 'GET', 'status', ADMIN)).json.data).toMatchObject({ parked: 1, conflicts: 1 });

    expect((await call(desktopUrl, 'GET', 'conflicts')).status).toBe(401);
    expect((await call(desktopUrl, 'GET', 'conflicts', STAFF)).status).toBe(403);
    const list = await call(desktopUrl, 'GET', 'conflicts', ADMIN);
    expect(list.status).toBe(200);
    const [item] = list.json.data;
    expect(item).toMatchObject({ kind: 'CONFLICT', code: 'CLOUD_CHANGED', cloudChecked: true });
    expect(item.changes[0]).toMatchObject({ table: 'Category', rowId: 'c1', refused: true });
    expect(item.changes[0].fields).toEqual([{ column: 'name', base: 'Panels', mine: 'Desktop name', cloud: 'Cloud name', changedByMe: true, changedInCloud: true }]);

    expect((await call(desktopUrl, 'POST', `conflicts/${item.id}/keep-cloud`, STAFF)).status).toBe(403);
    expect((await call(desktopUrl, 'POST', 'conflicts/424242/keep-cloud', ADMIN)).status).toBe(404);
    expect((await call(desktopUrl, 'POST', 'conflicts/abc/retry', ADMIN)).status).toBe(404);

    // Retry without a fix: sent again, refused again, cloud untouched.
    expect((await call(desktopUrl, 'POST', `conflicts/${item.id}/retry`, ADMIN)).json.data).toMatchObject({ status: 'OK', requeued: 1 });
    expect((await call(desktopUrl, 'POST', 'run', ADMIN)).json.data).toMatchObject({ status: 'PARKED' });
    expect((await cloud.query(`SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).rows[0].name).toBe('Cloud name');

    // Keep cloud with the cloud down: refused with 503 and nothing changes.
    await cloudApp.close();
    const [again] = (await call(desktopUrl, 'GET', 'conflicts', ADMIN)).json.data;
    expect(again).toMatchObject({ cloudChecked: false });
    expect((await call(desktopUrl, 'POST', `conflicts/${again.id}/keep-cloud`, ADMIN)).status).toBe(503);
    expect((await call(desktopUrl, 'GET', 'status', ADMIN)).json.data).toMatchObject({ conflicts: 1 });

    // Cloud back: Keep cloud finishes the job.
    ({ app: cloudApp, url: cloudUrl } = await boot());
    process.env.SYNC_CLOUD_URL = cloudUrl;
    const kept = await call(desktopUrl, 'POST', `conflicts/${again.id}/keep-cloud`, ADMIN);
    expect(kept.status).toBe(201);
    expect(kept.json.data).toMatchObject({ status: 'OK', discarded: 1, applied: 1 });
    expect((await local.query(`SELECT "name" FROM "Category" WHERE "id" = 'c1'`)).rows[0].name).toBe('Cloud name');
    expect((await call(desktopUrl, 'GET', 'status', ADMIN)).json.data).toMatchObject({ parked: 0, conflicts: 0 });
    expect((await call(desktopUrl, 'GET', 'conflicts', ADMIN)).json.data).toEqual([]);
  });
});
