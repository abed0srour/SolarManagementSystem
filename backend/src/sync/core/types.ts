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

/** The cloud answered, and the answer was no. Not the same as getting no answer. */
export class CloudError extends Error {
  constructor(readonly status: number) {
    super(`cloud answered ${status}`);
  }
}

export type RefusalCode = 'SIGN_IN' | 'NOT_ALLOWED' | 'TOO_LARGE' | 'SERVER_ERROR' | 'REFUSED';

/** Why the cloud said no, or null when there was no real answer and trying later is all that is needed. */
export function refusal(err: unknown): RefusalCode | null {
  if (!(err instanceof CloudError) || [408, 429, 502, 503, 504].includes(err.status)) return null;
  if (err.status === 401) return 'SIGN_IN';
  if (err.status === 403) return 'NOT_ALLOWED';
  if (err.status === 413) return 'TOO_LARGE';
  return err.status >= 500 ? 'SERVER_ERROR' : 'REFUSED';
}

export type SyncRunResult =
  | { status: 'OK'; sent: number; batches: number }
  | { status: 'REFUSED'; code: RefusalCode; error: string }
  | { status: 'NOTHING' }
  | { status: 'OFFLINE'; error: string }
  | { status: 'SCHEMA_MISMATCH'; cloud: string; client: string }
  | { status: 'BLOCKED'; parked: number }
  | { status: 'PARKED'; batchId: string; reason: string };

export { SYNC_ALLOWED_TABLES } from './sync-tables';

/* ------------------------- snapshot and pull (cloud to desktop) ------------------------- */

/** A row in the wire format (see normalize.ts). */
export type WireRow = Record<string, unknown>;

export interface FeedRequest {
  /** "I have every change from transactions older than this." Initially the snapshot's xmin. */
  cursor: string;
  /** The snapshot the desktop was loaded from: changes it already contains are not sent again. */
  snapshot?: string | null;
  /** Upper bound of the window being read (exclusive); omitted on the first page, the cloud picks it. */
  upper?: string | null;
  /** Last change number already received inside this window. */
  afterSeq?: string | null;
  limit?: number;
}

export interface FeedChange {
  seq: string;
  table: string;
  op: Op;
  rowId: string;
  /** The row after the change; null for a delete. */
  row: WireRow | null;
  /** The device whose push caused it, or null for the website. */
  origin: string | null;
}

export interface FeedResponse {
  upper: string;
  changes: FeedChange[];
  /** True when this page ended the window. */
  done: boolean;
}

export interface RowsRequestItem {
  table: string;
  ids: string[];
}
/** table -> id -> row. An id that is missing from the answer no longer exists in the cloud. */
export type RowsResponse = Record<string, Record<string, WireRow>>;

/** What the desktop needs to load a snapshot and keep pulling. HTTP in production, a direct call in tests. */
export interface PullTransport {
  schema(): Promise<string>;
  /** NDJSON lines, one record per line (see snapshot.ts). */
  snapshot(): AsyncIterable<string>;
  feed(req: FeedRequest): Promise<FeedResponse>;
  rows(items: RowsRequestItem[]): Promise<RowsResponse>;
}

/* ------------------------------ number blocks ------------------------------ */

export interface LeaseItem {
  entity: string;
  count: number;
}
export interface LeaseRequest {
  requestId: string;
  deviceId: string;
  items: LeaseItem[];
}
/** One reserved block: numbers rangeStart..rangeEnd of `entity` belong to the requesting device. */
export interface LeaseGrant {
  entity: string;
  rangeStart: number;
  rangeEnd: number;
}
export interface LeaseResponse {
  grants: LeaseGrant[];
  /** Entities the store has no counter for (nothing was reserved). */
  missing: string[];
}
export interface LeaseTransport {
  lease(req: LeaseRequest): Promise<LeaseResponse>;
}
