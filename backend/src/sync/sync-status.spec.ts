import { requiredPermission } from '../auth/permissions';
import { SyncController } from './sync.controller';

describe('GET /sync/status', () => {
  const before = process.env.DESKTOP_MODE;
  beforeAll(() => (process.env.DESKTOP_MODE = '1'));
  afterAll(() => (process.env.DESKTOP_MODE = before));

  it('is open to every signed-in user, while running a sync stays with the admin', () => {
    expect(requiredPermission('GET', '/api/sync/status')).toBeNull();
    expect(requiredPermission('POST', '/api/sync/run')?.permission).toBe('settings.write');
    expect(requiredPermission('POST', '/api/sync/auto')?.permission).toBe('settings.write');
    expect(requiredPermission('GET', '/api/sync/conflicts')?.permission).toBe('settings.read');
  });

  it('tells the screen whether this person may send the work', async () => {
    const ctl = new SyncController({ status: async () => ({ pending: 3 }) } as never);
    await expect(ctl.status({ permissions: ['sales.write'] } as never)).resolves.toEqual({ pending: 3, canSync: false });
    await expect(ctl.status({ permissions: ['settings.write'] } as never)).resolves.toEqual({ pending: 3, canSync: true });
  });
});
