import { randomBytes } from 'crypto';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Pool } from 'pg';
import { getTenantContext, runWithTenantContext } from '../../common/tenant-context';
import { setState, STATE } from '../../sync/core/sync-state';
import { OTHER_TENANT, pgAvailable, TENANT, TestCluster } from '../../sync/core/test-harness';
import { JwtAuthGuard } from '../jwt.guard';
import { SupabaseClaims } from '../supabase-claims';
import { OfflineAuthService } from './offline-auth.service';
import {
  backoffSeconds,
  enroll,
  GatewayRejected,
  GrantResult,
  login,
  OfflineAuthError,
  OfflineConfig,
  renew,
  revalidate,
  SupabaseGateway,
  unseal,
  verifyOfflineToken,
} from './offline-core';

/** Offline sign-in (DeviceCredential), real Postgres 17: enroll, sign in with no internet, backoff, 7-day limit, revocation, tenant lock. */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(120_000);

const cluster = new TestCluster();
let db: Pool;
let clock = new Date('2026-06-01T08:00:00Z');
const at = (ms: number) => (clock = new Date(clock.getTime() + ms));
const SEC = 1000;
const HOUR = 3600 * SEC;
const DAY = 24 * HOUR;
const vaultKey = randomBytes(32);
const cfg = (over: Partial<OfflineConfig> = {}): OfflineConfig => ({ vaultKey, now: () => clock, ...over });

const claimsFor = (over: Partial<SupabaseClaims> = {}): SupabaseClaims => ({
  sub: 'user-1',
  email: 'owner@alpha.test',
  exp: 0,
  role: 'tenant_admin',
  app_role: 'ADMIN',
  tenant_id: TENANT,
  tenant_name: 'Alpha',
  tenant_status: 'ACTIVE',
  permissions: ['sales.read', 'sales.write'],
  is_active: true,
  ...over,
});

/** A stand-in for Supabase. Tests flip `mode` to make it accept, reject or be unreachable. */
class FakeSupabase implements SupabaseGateway {
  password = 'correct horse';
  mode: 'ok' | 'reject' | 'down' = 'ok';
  claims: SupabaseClaims = claimsFor();
  calls = 0;
  private n = 0;
  private grant(): GrantResult {
    this.calls++;
    if (this.mode === 'down') throw new Error('ECONNREFUSED');
    if (this.mode === 'reject') throw new GatewayRejected('invalid_grant');
    return { refreshToken: `refresh-${++this.n}-secret`, claims: this.claims };
  }
  async signIn(_e: string, password: string) {
    if (this.mode === 'ok' && password !== this.password) throw new GatewayRejected('invalid_credentials');
    return this.grant();
  }
  async refresh(_rt: string) {
    return this.grant();
  }
}

let sb: FakeSupabase;
const row = async () => (await db.query(`SELECT * FROM "DeviceCredential"`)).rows[0];
const fail = async (p: Promise<unknown>): Promise<OfflineAuthError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(OfflineAuthError);
    return e as OfflineAuthError;
  }
  throw new Error('expected an OfflineAuthError, but it succeeded');
};
const setup = async (c = cfg()) => enroll(db, c, sb, { email: 'owner@alpha.test', password: sb.password, expectUserId: 'user-1' });
const signIn = (password = sb.password, c = cfg()) => login(db, c, { email: 'owner@alpha.test', password });

d('offline sign-in', () => {
  beforeAll(async () => {
    await cluster.start();
  }, 180_000);
  afterAll(async () => {
    await db?.end().catch(() => undefined);
    await cluster.stop();
  });
  beforeEach(async () => {
    await db?.end().catch(() => undefined);
    ({ local: db } = await cluster.pair());
    // The device was bootstrapped for Alpha.
    await setState(db, { [STATE.snapshotComplete]: 'true', [STATE.snapshotTenant]: TENANT });
    sb = new FakeSupabase();
    clock = new Date('2026-06-01T08:00:00Z');
  });

  describe('enroll and sign in', () => {
    it('signs in with no internet after one online enrollment, and the token carries the cached identity', async () => {
      await setup();
      sb.mode = 'down'; // from here on there is no Supabase at all
      const s = await signIn();
      expect(s.claims).toMatchObject({ sub: 'user-1', tenant_id: TENANT, app_role: 'ADMIN', permissions: ['sales.read', 'sales.write'] });
      expect(new Date(s.expiresAt).getTime() - clock.getTime()).toBe(4 * HOUR);
      const verified = await verifyOfflineToken(db, cfg(), s.token);
      expect(verified).toMatchObject({ sub: 'user-1', tenant_id: TENANT });
    });

    it('stores a hash and a sealed blob, never the password or the refresh token in the clear', async () => {
      await setup();
      const r = await row();
      expect(r.passwordHash).toMatch(/^scrypt\$/);
      expect(JSON.stringify(r)).not.toContain(sb.password);
      expect(r.sealed).not.toContain('refresh-1-secret');
      expect(unseal<{ refreshToken: string }>(cfg(), r.sealed).refreshToken).toBe('refresh-1-secret');
      expect(() => unseal(cfg({ vaultKey: randomBytes(32) }), r.sealed)).toThrow();
    });

    it('wrong password and unknown email look the same', async () => {
      await setup();
      const a = await fail(signIn('nope'));
      const b = await fail(login(db, cfg(), { email: 'nobody@alpha.test', password: 'x' }));
      expect([a.code, a.status]).toEqual(['INVALID_CREDENTIALS', 401]);
      expect([b.code, b.status]).toEqual(['INVALID_CREDENTIALS', 401]);
    });

    it('is case-insensitive on the email and re-enrolling replaces the record', async () => {
      await setup();
      await enroll(db, cfg(), sb, { email: 'OWNER@alpha.test', password: sb.password });
      expect((await db.query(`SELECT 1 FROM "DeviceCredential"`)).rowCount).toBe(1);
      await login(db, cfg(), { email: 'Owner@Alpha.test', password: sb.password });
    });

    it('refuses to enroll for a wrong password, no internet, another account, a platform admin, an inactive account or another store', async () => {
      expect((await fail(enroll(db, cfg(), sb, { email: 'owner@alpha.test', password: 'wrong' }))).code).toBe('INVALID_CREDENTIALS');
      sb.mode = 'down';
      const down = await fail(enroll(db, cfg(), sb, { email: 'owner@alpha.test', password: sb.password }));
      expect([down.code, down.status]).toEqual(['NEEDS_INTERNET', 503]);
      sb.mode = 'ok';
      expect((await fail(enroll(db, cfg(), sb, { email: 'owner@alpha.test', password: sb.password, expectUserId: 'someone-else' }))).code).toBe('ENROLL_REFUSED');
      sb.claims = claimsFor({ role: 'super_admin', app_role: 'SUPER_ADMIN', tenant_id: null });
      expect((await fail(setup())).code).toBe('ENROLL_REFUSED');
      sb.claims = claimsFor({ is_active: false });
      expect((await fail(setup())).code).toBe('ENROLL_REFUSED');
      sb.claims = claimsFor({ tenant_status: 'SUSPENDED' });
      expect((await fail(setup())).code).toBe('ENROLL_REFUSED');
      sb.claims = claimsFor({ tenant_id: OTHER_TENANT });
      expect((await fail(setup())).code).toBe('TENANT_MISMATCH');
      expect((await db.query(`SELECT 1 FROM "DeviceCredential"`)).rowCount).toBe(0);
    });

    it('does not sign in on a device that has no store data yet', async () => {
      await setup();
      await setState(db, { [STATE.snapshotComplete]: null, [STATE.snapshotTenant]: null });
      expect((await fail(signIn())).code).toBe('NOT_BOOTSTRAPPED');
    });
  });

  describe('wrong-password backoff', () => {
    it('allows 3 tries, then 30 s, 60 s, 120 s ... capped at one hour', () => {
      expect([1, 2, 3, 4, 5, 6, 12, 40].map(backoffSeconds)).toEqual([0, 0, 30, 60, 120, 240, 3600, 3600]);
    });

    it('locks after the third wrong password, refuses even the right one while locked, then recovers', async () => {
      await setup();
      for (let i = 0; i < 2; i++) expect((await fail(signIn('bad'))).retryAfterSeconds).toBeUndefined();
      const third = await fail(signIn('bad'));
      expect(third.retryAfterSeconds).toBe(30);

      const locked = await fail(signIn()); // the right password, still locked
      expect([locked.code, locked.status]).toEqual(['LOCKED', 429]);
      expect(locked.retryAfterSeconds).toBe(30);

      at(31 * SEC);
      const fourth = await fail(signIn('bad'));
      expect(fourth.retryAfterSeconds).toBe(60); // doubled
      at(61 * SEC);
      await signIn(); // right password after the wait
      const r = await row();
      expect([r.failedAttempts, r.lockedUntil]).toEqual([0, null]); // success resets the count
      expect((await fail(signIn('bad'))).retryAfterSeconds).toBeUndefined();
    });

    it('counts every attempt even when they arrive at the same moment', async () => {
      await setup();
      const results = await Promise.all(Array.from({ length: 8 }, () => signIn('bad').then(() => 'ok', (e: OfflineAuthError) => e.code)));
      // Each attempt is either counted or turned away because an earlier one already locked the account; none is lost.
      const counted = results.filter((c) => c === 'INVALID_CREDENTIALS').length;
      expect(counted + results.filter((c) => c === 'LOCKED').length).toBe(8);
      // Only the three free tries are ever checked; the rest of the burst meets the lock.
      expect(counted).toBe(3);
      expect((await row()).failedAttempts).toBe(counted);
      await db.query(`UPDATE "DeviceCredential" SET "failedAttempts" = 30, "lockedUntil" = NULL`);
      expect((await fail(signIn('bad'))).retryAfterSeconds).toBe(3600);
    });
  });

  describe('7-day offline limit and the 4-hour session', () => {
    it('works until 7 days after the last online check, then asks for an online sign-in', async () => {
      await setup();
      at(7 * DAY - SEC);
      await signIn();
      at(2 * SEC);
      const e = await fail(signIn());
      expect([e.code, e.status]).toEqual(['EXPIRED_OFFLINE', 403]);
    });

    it('an online re-check starts the 7 days again', async () => {
      await setup();
      at(6 * DAY);
      expect((await revalidate(db, cfg(), sb))[0].status).toBe('VERIFIED');
      at(6 * DAY); // 12 days after enrollment, 6 after the re-check
      await signIn();
    });

    it('a session lasts 4 hours, can be renewed while valid, and then must sign in again', async () => {
      await setup();
      const s = await signIn();
      at(3 * HOUR);
      await verifyOfflineToken(db, cfg(), s.token);
      const r = await renew(db, cfg(), s.token);
      expect(new Date(r.expiresAt).getTime()).toBe(clock.getTime() + 4 * HOUR);
      at(2 * HOUR); // the original has now lapsed, the renewed one has not
      expect((await fail(verifyOfflineToken(db, cfg(), s.token))).code).toBe('BAD_TOKEN');
      await verifyOfflineToken(db, cfg(), r.token);
      at(3 * HOUR);
      expect((await fail(renew(db, cfg(), r.token))).code).toBe('BAD_TOKEN');
    });

    it('rejects a tampered token, one from another device key, and one from the website', async () => {
      await setup();
      const s = await signIn();
      const [h, b, sig] = s.token.split('.');
      const body = JSON.parse(Buffer.from(b, 'base64url').toString());
      const forged = `${h}.${Buffer.from(JSON.stringify({ ...body, app_role: 'SUPER_ADMIN' })).toString('base64url')}.${sig}`;
      expect((await fail(verifyOfflineToken(db, cfg(), forged))).code).toBe('BAD_TOKEN');
      expect((await fail(verifyOfflineToken(db, cfg({ vaultKey: randomBytes(32) }), s.token))).code).toBe('BAD_TOKEN');
      expect((await fail(verifyOfflineToken(db, cfg(), 'not.a.token'))).code).toBe('BAD_TOKEN');
    });
  });

  describe('revoked accounts', () => {
    it('Supabase rejecting the account wipes the record and locks offline sign-in, including open sessions', async () => {
      await setup();
      const s = await signIn();
      sb.mode = 'reject';
      expect(await revalidate(db, cfg(), sb)).toEqual([{ email: 'owner@alpha.test', status: 'REVOKED' }]);
      const r = await row();
      expect([r.passwordHash, r.sealed]).toEqual(['', '']);
      expect(r.revokedAt).not.toBeNull();
      const e = await fail(signIn());
      expect([e.code, e.status]).toEqual(['REVOKED', 403]);
      expect((await fail(verifyOfflineToken(db, cfg(), s.token))).status).toBe(401); // the open session stops too
    });

    it('being offline is not a reason to lock anyone out', async () => {
      await setup();
      sb.mode = 'down';
      expect(await revalidate(db, cfg(), sb)).toEqual([{ email: 'owner@alpha.test', status: 'NETWORK' }]);
      expect((await row()).revokedAt).toBeNull();
      await signIn();
    });

    it('a deactivated account, a suspended store or a changed store is revoked even though the refresh worked', async () => {
      for (const change of [{ is_active: false }, { tenant_status: 'SUSPENDED' }, { tenant_id: OTHER_TENANT }, { sub: 'different-user' }]) {
        await db.query(`DELETE FROM "DeviceCredential"`);
        sb.mode = 'ok';
        sb.claims = claimsFor();
        await setup();
        sb.claims = claimsFor(change as Partial<SupabaseClaims>);
        expect((await revalidate(db, cfg(), sb))[0].status).toBe('REVOKED');
        expect((await fail(signIn())).code).toBe('REVOKED');
      }
    });

    it('a good re-check keeps the newest refresh token and the latest permissions', async () => {
      await setup();
      sb.claims = claimsFor({ app_role: 'VIEWER', permissions: ['sales.read'] });
      await revalidate(db, cfg(), sb);
      const sealed = unseal<{ refreshToken: string; claims: SupabaseClaims }>(cfg(), (await row()).sealed);
      expect(sealed.refreshToken).toBe('refresh-2-secret');
      expect((await signIn()).claims).toMatchObject({ app_role: 'VIEWER', permissions: ['sales.read'] });
    });

    it('signing in online again brings a revoked account back', async () => {
      await setup();
      sb.mode = 'reject';
      await revalidate(db, cfg(), sb);
      sb.mode = 'ok';
      await setup();
      await signIn();
    });

    it('a record that cannot be decrypted (device key changed) is turned off, not trusted', async () => {
      await setup();
      const e = await fail(signIn(sb.password, cfg({ vaultKey: randomBytes(32) })));
      expect(e.code).toBe('REVOKED');
      expect((await row()).revokedAt).not.toBeNull();
    });
  });

  describe('store lock', () => {
    it('refuses an account from another store, at sign-in and for tokens already issued', async () => {
      await setup();
      const s = await signIn();
      await setState(db, { [STATE.snapshotTenant]: OTHER_TENANT }); // the device now holds a different store
      expect((await fail(signIn())).code).toBe('TENANT_MISMATCH');
      expect((await fail(verifyOfflineToken(db, cfg(), s.token))).status).toBe(401);
    });

    it('an account remembered before any store was loaded cannot sign in to a different store later', async () => {
      await setState(db, { [STATE.snapshotComplete]: null, [STATE.snapshotTenant]: null });
      sb.claims = claimsFor({ tenant_id: OTHER_TENANT });
      await setup(); // allowed: nothing is loaded yet
      await setState(db, { [STATE.snapshotComplete]: 'true', [STATE.snapshotTenant]: TENANT });
      expect((await fail(signIn())).code).toBe('TENANT_MISMATCH');
    });
  });

  describe('the request guard', () => {
    const ctxFor = (token: string | undefined) => {
      const request: any = { headers: token ? { authorization: `Bearer ${token}` } : {} };
      const context = { getHandler: () => function handler() {}, getClass: () => class Controller {}, switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
      return { request, context };
    };
    let svc: OfflineAuthService;
    const website = { verify: jest.fn(async () => claimsFor({ sub: 'web-user' })) };
    const guard = () => new JwtAuthGuard(website as never, new Reflector(), { refresh: async (c: unknown) => c } as never, svc);
    const saved = { ...process.env };

    beforeEach(async () => {
      const url = `postgresql://postgres@127.0.0.1:${cluster.port}/${(await db.query('SELECT current_database() AS n')).rows[0].n}`;
      process.env.DESKTOP_MODE = '1';
      process.env.DATABASE_URL = url;
      process.env.DESKTOP_VAULT_KEY = vaultKey.toString('base64');
      svc = new OfflineAuthService();
      svc.gateway = sb;
      website.verify.mockClear();
    });
    afterEach(async () => {
      process.env = { ...saved };
      svc.onModuleDestroy();
    });

    it('accepts an offline session, sets who and which store, and never asks the website verifier', async () => {
      await svc.enroll({ id: 'user-1', email: 'owner@alpha.test' }, sb.password);
      const s = await svc.login('owner@alpha.test', sb.password);
      const { request, context } = ctxFor(s.token);
      await runWithTenantContext(async () => {
        expect(await guard().canActivate(context)).toBe(true);
        expect(getTenantContext()).toMatchObject({ tenantId: TENANT, mode: 'TENANT', userId: 'user-1' });
      });
      expect(request.user).toMatchObject({ id: 'user-1', tenantId: TENANT, role: 'ADMIN', permissions: ['sales.read', 'sales.write'] });
      expect(website.verify).not.toHaveBeenCalled();
    });

    it('turns a revoked or lapsed offline session into a 401', async () => {
      await svc.enroll({ id: 'user-1', email: 'owner@alpha.test' }, sb.password);
      const s = await svc.login('owner@alpha.test', sb.password);
      sb.mode = 'reject';
      await svc.revalidateAll();
      await expect(guard().canActivate(ctxFor(s.token).context)).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('ignores offline tokens on the website (no DESKTOP_MODE) and leaves normal tokens alone', async () => {
      await svc.enroll({ id: 'user-1', email: 'owner@alpha.test' }, sb.password);
      const s = await svc.login('owner@alpha.test', sb.password);
      process.env.DESKTOP_MODE = '0';
      website.verify.mockRejectedValueOnce(new UnauthorizedException('Invalid or expired token'));
      await expect(guard().canActivate(ctxFor(s.token).context)).rejects.toThrow('Invalid or expired token');
      process.env.DESKTOP_MODE = '1';
      await runWithTenantContext(async () => {
        await guard().canActivate(ctxFor('a-supabase-token').context);
      });
      expect(website.verify).toHaveBeenCalledWith('a-supabase-token');
    });
  });
});
