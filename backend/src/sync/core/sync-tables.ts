/**
 * Which tables take part in offline sync, and how. Every Prisma model must appear
 * in exactly one list; a test fails the build otherwise, so a model added later
 * cannot silently go unsynced.
 */

/** Written on the desktop, pushed to the cloud (capture triggers are installed on these). */
export const PUSHED_TABLES = [
  'AttendanceEntry',
  'Attachment',
  'AttributeDefinition',
  'AuditLog', // append-only; the record of what happened offline
  'CashClose',
  'CashMovement',
  'Category',
  'Client',
  'ClientAddress',
  'CompatibilityLink',
  'EnergyReading',
  'Expense',
  'GoodsReceipt',
  'Installation',
  'Invoice',
  'InvoiceItem',
  'MaintenanceContract',
  'Payment',
  'PaymentSchedule',
  'PriceHistory',
  'Product',
  'ProductAttribute',
  'ProductUnit',
  'ProductUnitEvent',
  'PurchaseOrder',
  'PurchaseOrderItem',
  'Quotation',
  'QuotationItem',
  'Refund',
  'ReturnItem',
  'SalesOrder',
  'SalesOrderItem',
  'ServiceJob',
  'Setting',
  'StockLevel',
  'StockMovement',
  'StoreCreditEntry',
  'SubCategory',
  'Supplier',
  'SupplierProduct',
  'SupplierReturn',
  'WarrantyClaim',
  'Warehouse',
  'Worker',
] as const;

/**
 * Copied to the desktop (snapshot and pull) but never pushed back. The desktop
 * needs them for foreign keys and numbering; user management stays online-only.
 */
export const PULL_ONLY_TABLES = [
  'Tenant',
  'User',
  // Document numbers: offline numbering will use NumberLease blocks (Phase 2), not these rows.
  'NumberSequence',
] as const;

/** Never leave the cloud: credentials, sessions and server-side housekeeping. */
export const CLOUD_ONLY_TABLES = [
  // Table `profiles`: one row per Supabase Auth account (id references auth.users, which holds the credentials and
  // never leaves the cloud). Offline sign-in is a separate decision; until then the desktop does not carry it.
  'Profile',
  'RefreshToken',
  'PasswordResetToken',
  'VerificationCode',
  'LoginHistory',
  'BackupLog',
  'Notification',
] as const;

export const SYNC_ALLOWED_TABLES = PUSHED_TABLES;

/** Everything the desktop holds a copy of: what a snapshot carries and what the cloud change feed covers. */
export const SNAPSHOT_TABLES = [...PUSHED_TABLES, ...PULL_ONLY_TABLES] as const;

/**
 * Setting keys that belong to one device (desktop.*) or to the cloud's own scheduler (backup.*).
 * They are neither pushed nor pulled. The same pattern is in sync_capture() in 001_sync_infrastructure.sql.
 */
export const DEVICE_LOCAL_SETTING_KEY = /^(desktop|backup)\./;
export type PushedTable = (typeof PUSHED_TABLES)[number];

/** Parents before children, so a snapshot or pull can insert with foreign keys enforced. */
export function dependencyOrder(edges: Array<{ child: string; parent: string }>, tables: readonly string[]): string[] {
  const set = new Set(tables);
  const deps = new Map<string, Set<string>>(tables.map((t) => [t, new Set<string>()]));
  for (const e of edges) {
    if (e.child !== e.parent && set.has(e.child) && set.has(e.parent)) deps.get(e.child)!.add(e.parent);
  }
  const out: string[] = [];
  const done = new Set<string>();
  const visit = (t: string, stack: string[]) => {
    if (done.has(t)) return;
    if (stack.includes(t)) return; // a cycle (self/mutual FK): break it, order within the cycle is arbitrary
    for (const p of [...deps.get(t)!].sort()) visit(p, [...stack, t]);
    done.add(t);
    out.push(t);
  };
  for (const t of [...tables].sort()) visit(t, []);
  return out;
}

/** SQL that installs the capture trigger on every pushed table. Written to desktop/sql/002. */
export function triggerSql(): string {
  const list = [...PUSHED_TABLES].sort().map((t) => `  '${t}'`).join(',\n');
  return `-- GENERATED from backend/src/sync/core/sync-tables.ts. Do not edit by hand:
--   cd backend && npx ts-node src/sync/core/generate-trigger-sql.ts
-- A test fails if this file is out of date.
SELECT sync_install_triggers(ARRAY[
${list}
]);
`;
}

/** SQL that installs the cloud change-feed trigger on every snapshot table. Written to desktop/sql/004. */
export function feedTriggerSql(): string {
  const list = [...SNAPSHOT_TABLES].sort().map((t) => `  '${t}'`).join(',\n');
  return `-- GENERATED from backend/src/sync/core/sync-tables.ts. Do not edit by hand:
--   cd backend && npx ts-node src/sync/core/generate-trigger-sql.ts
-- Cloud / staging only (see 003). A test fails if this file is out of date.
SELECT sync_feed_install_triggers(ARRAY[
${list}
]);
`;
}
