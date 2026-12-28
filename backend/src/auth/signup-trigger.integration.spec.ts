import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';

/**
 * The auth.users triggers against a real database: who gets a profile, and with
 * what power. Accounts are written the way hosted GoTrue writes them -- the row
 * first, app_metadata in a second statement.
 *
 * Opt-in: set TEST_DATABASE_URL to a throwaway database with
 * desktop/sql/000_auth_stub.sql and supabase/migrations applied.
 */
const TEST_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_URL ? describe : describe.skip;

describeIfDb('sign-up triggers', () => {
  const db = new PrismaClient({ datasources: { db: { url: TEST_URL ?? 'postgresql://unused' } } });
  const tenant = randomUUID();
  const created: string[] = [];

  const signUp = async (meta: object = {}) => {
    const id = randomUUID();
    created.push(id);
    await db.$executeRawUnsafe(
      `INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1::uuid, $2, $3::jsonb)`,
      id,
      `${id}@test.local`,
      JSON.stringify(meta),
    );
    return id;
  };

  const assign = (id: string, meta: object) =>
    db.$executeRawUnsafe(
      `UPDATE auth.users SET raw_app_meta_data = raw_app_meta_data || $2::jsonb WHERE id = $1::uuid`,
      id,
      JSON.stringify(meta),
    );

  const profile = async (id: string) => {
    const rows = await db.$queryRawUnsafe<{ role: string; tenant_id: string | null; app_role: string }[]>(
      `SELECT role, tenant_id, app_role FROM public.profiles WHERE id = $1::uuid`,
      id,
    );
    return rows[0] ?? null;
  };

  beforeAll(async () => {
    await db.$executeRawUnsafe(
      `INSERT INTO public."Tenant" ("id", "name", "slug", "createdAt", "updatedAt") VALUES ($1, 'Trigger test', $1, NOW(), NOW())`,
      tenant,
    );
  });

  afterAll(async () => {
    for (const id of created) {
      await db.$executeRawUnsafe(`DELETE FROM auth.users WHERE id = $1::uuid`, id);
      await db.$executeRawUnsafe(`DELETE FROM public."User" WHERE "id" = $1`, id);
    }
    await db.$executeRawUnsafe(`DELETE FROM public."Tenant" WHERE "id" = $1`, tenant);
    await db.$disconnect();
  });

  it('gives a public sign-up no profile', async () => {
    const id = await signUp({ provider: 'email', providers: ['email'] });
    expect(await profile(id)).toBeNull();
    await assign(id, { providers: ['email', 'google'] });
    expect(await profile(id)).toBeNull();
  });

  it('creates a staff member when the role arrives after the insert', async () => {
    const id = await signUp();
    await assign(id, { role: 'staff', tenant_id: tenant, app_role: 'MANAGER', permissions: [] });
    expect(await profile(id)).toEqual({ role: 'staff', tenant_id: tenant, app_role: 'MANAGER' });
  });

  it('creates a store owner when the role arrives with the insert', async () => {
    const id = await signUp({ role: 'tenant_admin', tenant_id: tenant });
    expect(await profile(id)).toEqual({ role: 'tenant_admin', tenant_id: tenant, app_role: 'ADMIN' });
  });

  it('creates a super admin only when it is named', async () => {
    const id = await signUp();
    await assign(id, { role: 'super_admin', tenant_id: null, app_role: 'SUPER_ADMIN' });
    expect(await profile(id)).toEqual({ role: 'super_admin', tenant_id: null, app_role: 'SUPER_ADMIN' });
  });
});
