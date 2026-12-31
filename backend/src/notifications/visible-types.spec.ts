import { ROLE_PERMISSIONS } from '../auth/permissions';
import { visibleTypes } from './visible-types';

describe('who sees which notification', () => {
  it('keeps money from staff', () => {
    const types = visibleTypes(ROLE_PERMISSIONS.STAFF);
    expect(types).toContain('LOW_STOCK');
    expect(types).not.toContain('PAYMENT_OVERDUE');
  });

  it('shows the admin everything', () => expect(visibleTypes(ROLE_PERMISSIONS.ADMIN)).toHaveLength(10));
});
