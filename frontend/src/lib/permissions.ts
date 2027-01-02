import type { SessionClaims } from './claims';

/*
 * What each role may open, to decide what to show. The server's own list
 * (backend `auth/permissions.ts`) is the one that decides what is allowed.
 */
const MODULES = ['catalog', 'inventory', 'sales', 'purchasing', 'finance', 'operations', 'workers', 'reports', 'settings', 'users'];
const read = (modules: string[]) => modules.map((m) => `${m}.read`);

const ROLE_PERMISSIONS: Record<string, string[]> = {
  ADMIN: read(MODULES),
  MANAGER: read(['catalog', 'inventory', 'sales', 'purchasing', 'operations', 'finance', 'reports', 'workers']),
  STAFF: read(['sales', 'inventory', 'catalog', 'purchasing', 'operations']),
  VIEWER: read(MODULES.filter((m) => m !== 'users' && m !== 'settings')),
};

/** The module each page reads from, by its first path segment. */
const PAGE_MODULE: Record<string, string> = {
  dashboard: 'reports', reports: 'reports',
  products: 'catalog', categories: 'catalog', 'product-buyers': 'catalog',
  inventory: 'inventory', serials: 'inventory', 'product-history': 'inventory',
  clients: 'sales', quotations: 'sales', 'sales-orders': 'sales', refunds: 'sales', warehouse: 'sales',
  invoices: 'finance', payments: 'finance', receipts: 'finance', 'day-close': 'finance', expenses: 'finance',
  suppliers: 'purchasing', 'purchase-orders': 'purchasing', 'purchase-returns': 'purchasing',
  warranty: 'operations', 'service-jobs': 'operations',
  workers: 'workers', settings: 'settings', audit: 'settings',
};

const ROLE_WRITES: Record<string, string[]> = {
  ADMIN: MODULES,
  MANAGER: ['catalog', 'inventory', 'sales', 'purchasing', 'operations'],
  STAFF: ['sales', 'inventory'],
};

/** Whether to offer an action that changes this module's records. */
export function mayWrite(claims: SessionClaims | null, module: string): boolean {
  if (!claims) return false;
  return claims.permissions.length
    ? claims.permissions.includes(`${module}.write`)
    : (ROLE_WRITES[claims.appRole] ?? []).includes(module);
}

/** Whether this account may open the page. Pages with no module are open to everyone. */
export function mayOpen(claims: SessionClaims | null, path: string): boolean {
  const module = PAGE_MODULE[path.split('/')[1] ?? ''];
  if (!module || !claims) return true;
  const granted = claims.permissions.length ? claims.permissions : (ROLE_PERMISSIONS[claims.appRole] ?? []);
  return granted.includes(`${module}.read`);
}
