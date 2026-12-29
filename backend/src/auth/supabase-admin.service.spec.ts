import { SupabaseAdminService } from './supabase-admin.service';

describe('SupabaseAdminService.inviteUser', () => {
  const input = { email: 'new@test.local', role: 'staff', tenantId: 't1' };
  const build = (existingProfile: object | null) => {
    const api = {
      inviteUserByEmail: jest.fn().mockResolvedValue({ data: { user: { id: 'u1' } }, error: null }),
      updateUserById: jest.fn().mockResolvedValue({ error: { message: 'boom' } }),
      deleteUser: jest.fn().mockResolvedValue({ error: null }),
    };
    const prisma = { profile: { findUnique: jest.fn().mockResolvedValue(existingProfile) } };
    const service = new SupabaseAdminService(prisma as any, { forget: jest.fn() } as any);
    (service as any).client = { auth: { admin: api } };
    return { service, api };
  };

  it('removes the half-made account when the store cannot be assigned', async () => {
    const { service, api } = build(null);
    await expect(service.inviteUser(input)).rejects.toThrow('boom');
    expect(api.deleteUser).toHaveBeenCalledWith('u1');
  });

  it('keeps an account that already had a profile', async () => {
    const { service, api } = build({ id: 'u1' });
    await expect(service.inviteUser(input)).rejects.toThrow('boom');
    expect(api.deleteUser).not.toHaveBeenCalled();
  });
});
