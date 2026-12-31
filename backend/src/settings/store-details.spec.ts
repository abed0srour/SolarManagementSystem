import { isAlwaysAllowedRoute, requiredPermission } from '../auth/permissions';
import { SettingsService } from './settings.service';

describe('store details', () => {
  it('are readable by anyone signed in, and nothing else under settings is', () => {
    expect(requiredPermission('GET', '/api/settings/company')).toBeNull();
    expect(requiredPermission('PUT', '/api/settings/company')?.permission).toBe('settings.write');
    expect(requiredPermission('GET', '/api/settings')?.permission).toBe('settings.read');
    expect(requiredPermission('GET', '/api/settings/sequences')?.permission).toBe('settings.read');
    // The platform owner has no store, so this stays closed to them.
    expect(isAlwaysAllowedRoute('/api/settings/company')).toBe(false);
  });

  it('leave out whatever else is saved with them', async () => {
    const saved = { name: 'Shop', phone: '70 000000', logoUrl: '/logo.png', internalNote: 'private' };
    const prisma = { setting: { findMany: async () => [{ key: 'company', value: saved }] } };
    const service = new SettingsService(prisma as never, {} as never);
    await expect(service.company()).resolves.toEqual({ company: { name: 'Shop', phone: '70 000000', logoUrl: '/logo.png' } });
  });
});
