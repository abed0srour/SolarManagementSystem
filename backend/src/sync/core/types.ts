export type Op = 'INSERT' | 'UPDATE' | 'DELETE';

export interface SyncChangeRow {
  seq: number;
  table: string;
  op: Op;
  rowId: string;
  tenantId: string | null;
  oldRow: Record<string, unknown> | null;
  newRow: Record<string, unknown> | null;
  /** Facts only the desktop knew at capture time (e.g. stock on hand before a receipt). */
  meta?: Record<string, string> | null;
}

export interface SyncBatch {
  /** Stable across retries: `${deviceId}:${firstSeq}`. Changes are immutable once logged. */
  id: string;
  deviceId: string;
  schemaFingerprint: string;
  changes: SyncChangeRow[];
}

export type PushResult =
  | { status: 'APPLIED' }
  | { status: 'DUPLICATE' }
  | { status: 'SCHEMA_MISMATCH'; cloud: string; client: string }
  | { status: 'CONFLICT'; changeSeq: number; reason: string }
  | { status: 'FAILED'; changeSeq: number; error: string };

/** What the desktop needs from the cloud. HTTP in production, a direct call in tests. */
export interface SyncTransport {
  schema(): Promise<string>;
  applied(batchIds: string[]): Promise<string[]>;
  push(batch: SyncBatch): Promise<PushResult>;
}

export type SyncRunResult =
  | { status: 'OK'; sent: number; batches: number }
  | { status: 'NOTHING' }
  | { status: 'OFFLINE'; error: string }
  | { status: 'SCHEMA_MISMATCH'; cloud: string; client: string }
  | { status: 'BLOCKED'; parked: number }
  | { status: 'PARKED'; batchId: string; reason: string };

/**
 * Tables the cloud will accept changes for. Anything else is refused outright:
 * a pushed batch can never reach auth, profiles, tokens or the sync tables.
 */
export const SYNC_ALLOWED_TABLES = [
  'PurchaseOrder',
  'PurchaseOrderItem',
  'GoodsReceipt',
  'Payment',
  'StockLevel',
  'StockMovement',
  'ProductUnit',
  'ProductUnitEvent',
  'Product',
  'PriceHistory',
  'AuditLog',
] as const;
