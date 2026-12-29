import { AccountStatusService } from './account-status.service';

const token = {
  sub: 'u1',
  exp: 0,
  role: 'staff',
  tenant_id: 't1',
  app_role: 'MANAGER',
  permissions: ['refunds.write'],
  is_active: true,
  tenant_status: 'ACTIVE',
};
const profile = {
  role: 'staff',
  appRole: 'MANAGER',
  permissions: [] as string[],
  isActive: true,
  tenantId: 't1',
  tenant: { status: 'ACTIVE', deletedAt: null as Date | null },
};

function accounts(row: object | null) {
  const findUnique = jest.fn().mockResolvedValue(row);
  return { service: new AccountStatusService({ profile: { findUnique } } as any), findUnique };
}

describe('the account behind a token', () => {
  const saved = process.env.DESKTOP_MODE;
  beforeAll(() => delete process.env.DESKTOP_MODE);
  afterAll(() => {
    if (saved !== undefined) process.env.DESKTOP_MODE = saved;
  });

  it('takes a new role and permissions from the database, not the token', async () => {
    const { service } = accounts({ ...profile, appRole: 'VIEWER' });
    await expect(service.refresh(token)).resolves.toMatchObject({ app_role: 'VIEWER', permissions: [] });
  });

  it.each([
    ['a suspended user', { ...profile, isActive: false }, 'deactivated'],
    ['a deleted user', null, 'no longer exists'],
    ['a suspended store', { ...profile, tenant: { status: 'SUSPENDED', deletedAt: null } }, 'suspended'],
    ['an archived store', { ...profile, tenant: { status: 'ACTIVE', deletedAt: new Date() } }, 'no longer active'],
  ])('refuses %s', async (_who, row, message) => {
    await expect(accounts(row).service.refresh(token)).rejects.toThrow(message);
  });

  it('remembers the answer until told to forget it', async () => {
    const { service, findUnique } = accounts(profile);
    await service.refresh(token);
    await service.refresh(token);
    expect(findUnique).toHaveBeenCalledTimes(1);

    findUnique.mockResolvedValue({ ...profile, isActive: false });
    service.forget('u1');
    await expect(service.refresh(token)).rejects.toThrow('deactivated');
  });
});
