import { NotificationType } from '@prisma/client';

/** The permission each kind of notification belongs to. */
const AREA: Record<NotificationType, string> = {
  LOW_STOCK: 'inventory.read',
  SHELF_LIFE_ALERT: 'inventory.read',
  PAYMENT_DUE: 'finance.read',
  PAYMENT_OVERDUE: 'finance.read',
  QUOTATION_EXPIRING: 'sales.read',
  WARRANTY_EXPIRING: 'operations.read',
  WARRANTY_CLAIM_OPENED: 'operations.read',
  MAINTENANCE_VISIT_DUE: 'operations.read',
  CONTRACT_EXPIRING: 'operations.read',
  READING_GAP: 'operations.read',
};

export const visibleTypes = (permissions: string[]): NotificationType[] =>
  (Object.keys(AREA) as NotificationType[]).filter((type) => permissions.includes(AREA[type]));
