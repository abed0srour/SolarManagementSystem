import type { Pool } from 'pg';
import { FileTransport, ReadFile, sendFiles } from './files';
import { PullClient, PullResult } from './pull-client';
import { CycleReport } from './scheduler';
import { SyncClient } from './sync-client';
import { refillLeases, RefillResult } from './lease';
import { LeaseTransport, PullTransport, SyncRunResult, SyncTransport } from './types';

const SENT_KEEP_DAYS = 30;

export interface CycleDetail {
  push: SyncRunResult;
  pull: PullResult | { status: 'SKIPPED'; why: string };
  /** Number blocks topped up after a good pull. A failure here never fails the cycle. */
  leases?: RefillResult;
}

/**
 * One automatic round: push what the desktop did, then pull what the cloud did.
 *
 * Push goes first so that a row the desktop edited is already in the cloud when its pull deferral is
 * settled. A parked batch does not stop the pull: pull defers any row that still has a local change.
 * Nothing here ever loads a snapshot, because that wipes local data and is always a deliberate action.
 */
export async function runCycle(
  local: Pool,
  transport: SyncTransport & PullTransport & Partial<LeaseTransport> & Partial<FileTransport>,
  deviceId: string,
  readFile?: ReadFile,
): Promise<CycleReport> {
  const { sendFile } = transport;
  const pictures = sendFile && readFile ? () => sendFiles(local, { sendFile }, readFile) : undefined;
  const push = await new SyncClient(local, transport, deviceId, pictures).run();
  if (push.status === 'OFFLINE') return { outcome: 'OFFLINE', detail: { push, pull: { status: 'SKIPPED', why: 'offline' } } as CycleDetail, error: push.error };
  if (push.status === 'SCHEMA_MISMATCH') {
    return { outcome: 'ERROR', detail: { push, pull: { status: 'SKIPPED', why: 'schema mismatch' } } as CycleDetail, error: 'SCHEMA_MISMATCH' };
  }

  const pull = await new PullClient(local, transport).pull();
  const detail: CycleDetail = { push, pull };
  // A refused upload does not stop what the website changed from arriving.
  if (push.status === 'REFUSED') return { outcome: 'ERROR', detail, error: push.code };
  if (pull.status === 'REFUSED') return { outcome: 'ERROR', detail, error: pull.code };
  if (pull.status === 'OFFLINE') return { outcome: 'OFFLINE', detail, error: pull.error };
  if (pull.status === 'SCHEMA_MISMATCH') return { outcome: 'ERROR', detail, error: 'SCHEMA_MISMATCH' };
  // What the cloud already has is only kept here for a while.
  await local.query(`DELETE FROM "SyncChange" WHERE "status" = 'SENT' AND "createdAt" < now() - make_interval(days => $1)`, [SENT_KEEP_DAYS]);
  // Online and in step with the cloud: the right moment to top up document-number blocks.
  try {
    detail.leases = await refillLeases(local, transport);
  } catch (e) {
    detail.leases = { status: 'OFFLINE', granted: 0, error: (e as Error).message };
  }
  return { outcome: 'OK', detail };
}
