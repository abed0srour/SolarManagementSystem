/**
 * Who sees the sign-in list, and who may change accounts.
 */
import { Client } from 'pg';
import { OTHER_TENANT, pgAvailable, TENANT, TestCluster } from '../sync/core/test-harness';
import { PrismaService } from '../prisma/prisma.service';
import { runAsTenant, runUnscoped } from '../common/tenant-context';
import { UsersService } from '../users/users.service';
import { AuthService } from './auth.service';
import { effectivePermissions } from './permissions';
import { AuthUser } from './user.decorator';

const run = pgAvailable ? describe : describe.skip;

const who = (id: string, role: string, extra: string[] = []): AuthUser => ({
  id,
  email: `${id}@alpha.test`,
  name: id,
  role,
  profileRole: role === 'SUPER_ADMIN' ? 'super_admin' : role === 'ADMIN' ? 'tenant_admin' : 'staff',
  tenantId: role === 'SUPER_ADMIN' ? null : TENANT,
  tenantName: null,
  permissions: [...effectivePermissions(role), ...extra],
});

run('access rights', () => {
  const cluster = new TestCluster();
  const saved = process.env.DATABASE_URL;
  let prisma: PrismaService;
  let auth: AuthService;

  const admin = who('boss', 'ADMIN');
  const viewer = who('viewer', 'VIEWER');
  const inStore = <T>(fn: () => Promise<T>) => runAsTenant(TENANT, fn);
  const seen = async (user: AuthUser) => {
    const list = () => auth.loginHistory(user, {});
    const { items, total } = await (user.tenantId ? inStore(list) : runUnscoped(list));
    expect(total).toBe(items.length);
    return items.map((i) => i.email).sort();
  };

  beforeAll(async () => {
    await cluster.start();
    const root = new Client(cluster.url('postgres'));
    await root.connect();
    await root.query('CREATE DATABASE rights TEMPLATE tmpl');
    await root.end();
    process.env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${cluster.port}/rights`;
    prisma = new PrismaService();
    auth = new AuthService(prisma, {} as any);

    const signIn = async (userId: string, tenantId: string) => {
      await prisma.user.create({ data: { id: userId, email: `${userId}@alpha.test`, name: userId, tenantId } });
      await prisma.loginHistory.create({ data: { userId, email: `${userId}@alpha.test`, success: true } });
    };
    await inStore(async () => {
      await signIn('boss', TENANT);
      await signIn('viewer', TENANT);
    });
    await runAsTenant(OTHER_TENANT, () => signIn('stranger', OTHER_TENANT));
  }, 600_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await cluster.stop();
    process.env.DATABASE_URL = saved;
  });

  it('shows staff only their own sign-ins', async () => {
    expect(await seen(viewer)).toEqual(['viewer@alpha.test']);
  }, 60_000);

  it('shows the whole store to someone who may see accounts, and no other store', async () => {
    expect(await seen(admin)).toEqual(['boss@alpha.test', 'viewer@alpha.test']);
    expect(await seen(who('viewer', 'VIEWER', ['users.read']))).toEqual(['boss@alpha.test', 'viewer@alpha.test']);
  }, 60_000);

  it('shows the platform administrator only their own', async () => {
    expect(await seen(who('stranger', 'SUPER_ADMIN'))).toEqual(['stranger@alpha.test']);
  }, 60_000);

  describe('account changes', () => {
    /** A store with its admin and one member of staff; nothing here may reach Supabase unless allowed. */
    const staff = { id: 'staff', role: 'staff', appRole: 'STAFF', permissions: [] as string[] };
    const boss = { id: 'boss', role: 'tenant_admin', appRole: 'ADMIN', permissions: [] as string[] };
    let db: any;
    let supabase: any;
    let users: UsersService;

    beforeEach(() => {
      db = {
        profile: {
          findUnique: jest.fn(({ where }) => Promise.resolve(where.id === 'boss' ? boss : staff)),
          update: jest.fn(() => Promise.resolve({})),
        },
        user: { updateMany: jest.fn() },
      };
      supabase = {
        createUser: jest.fn(),
        setPassword: jest.fn(),
        setBanned: jest.fn(() => Promise.resolve()),
        signOutEverywhere: jest.fn(),
        deleteUser: jest.fn(),
      };
      users = new UsersService(db, { log: jest.fn() } as any, supabase);
    });

    it('refuses everyone but the store admin, whatever their permissions', async () => {
      const manager = who('mgr', 'MANAGER', ['users.read', 'users.write']);
      const refused = /Only the store admin/;
      await expect(users.create(manager, { email: 'a@b.test', name: 'A', password: 'password1', role: 'STAFF' })).rejects.toThrow(refused);
      await expect(users.update(manager, 'staff', { password: 'password1' })).rejects.toThrow(refused);
      await expect(users.remove(manager, 'staff')).rejects.toThrow(refused);
      expect(db.profile.update).not.toHaveBeenCalled();
      expect(supabase.setPassword).not.toHaveBeenCalled();
      expect(supabase.deleteUser).not.toHaveBeenCalled();
    });

    it('never grants account management', async () => {
      await expect(users.update(admin, 'staff', { permissions: ['users.write'] })).rejects.toThrow(/Only the store admin/);
      expect(db.profile.update).not.toHaveBeenCalled();
    });

    it('lets the store admin change staff', async () => {
      await users.update(admin, 'staff', { role: 'MANAGER', permissions: ['users.read'] });
      await users.remove(admin, 'staff');
      expect(db.profile.update).toHaveBeenCalled();
      expect(supabase.deleteUser).toHaveBeenCalledWith('staff');
    });

    it('stops the store admin locking themselves out, but not renaming themselves', async () => {
      const own = /your own role or access/;
      await expect(users.update(admin, 'boss', { role: 'VIEWER' })).rejects.toThrow(own);
      await expect(users.update(admin, 'boss', { permissions: ['sales.read'] })).rejects.toThrow(own);
      await expect(users.update(admin, 'boss', { isActive: false })).rejects.toThrow(own);
      expect(db.profile.update).not.toHaveBeenCalled();
      await users.update(admin, 'boss', { name: 'New name', isActive: true });
      expect(db.profile.update).toHaveBeenCalled();
    });
  });
});
