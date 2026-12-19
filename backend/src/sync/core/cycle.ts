import type { Pool } from 'pg';
import { PullClient, PullResult } from './pull-client';
import { CycleReport } from './scheduler';
import { SyncClient } from './sync-client';
import { PullTransport, SyncRunResult, SyncTransport } from './types';

export interface CycleDetail {
  push: SyncRunResult;
  pull: PullResult | { status: 'SKIPPED'; why: string };
}

/**
 * One automatic round: push what the desktop did, then pull what the cloud did.
 *
 * Push goes first so that a row the desktop edited is already in the cloud when its pull deferral is
 * settled. A parked batch does not stop the pull: pull defers any row that still has a local change.
 * Nothing here ever loads a snapshot, because that wipes local data and is always a deliberate action.
 */
export async function runCycle(local: Pool, transport: SyncTransport & PullTransport, deviceId: string): Promise<CycleReport> {
  const push = await new SyncClient(local, transport, deviceId).run();
  if (push.status === 'OFFLINE') return { outcome: 'OFFLINE', detail: { push, pull: { status: 'SKIPPED', why: 'offline' } } as CycleDetail, error: push.error };
  if (push.status === 'SCHEMA_MISMATCH') {
    return { outcome: 'ERROR', detail: { push, pull: { status: 'SKIPPED', why: 'schema mismatch' } } as CycleDetail, error: 'SCHEMA_MISMATCH' };
  }

  const pull = await new PullClient(local, transport).pull();
  const detail: CycleDetail = { push, pull };
  if (pull.status === 'OFFLINE') return { outcome: 'OFFLINE', detail, error: pull.error };
  if (pull.status === 'SCHEMA_MISMATCH') return { outcome: 'ERROR', detail, error: 'SCHEMA_MISMATCH' };
  return { outcome: 'OK', detail };
}
