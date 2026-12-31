import { ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, Optional } from '@nestjs/common';
import { OfflineAuthService } from '../auth/offline/offline-auth.service';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { gzipSync } from 'zlib';
import { StorageService } from '../common/storage';
import { FileTransport, receiveFile } from './core/files';
import { applyBatch, appliedBatchIds } from './core/apply';
import { ConflictService } from './core/conflicts';
import { CycleDetail, runCycle } from './core/cycle';
import { CycleReport, SyncScheduler } from './core/scheduler';
import { FeedExpiredError, pruneFeed, readFeed, readRows } from './core/feed';
import { PullClient } from './core/pull-client';
import { SnapshotLoader } from './core/snapshot-loader';
import { SnapshotService } from './core/snapshot';
import { getState, snapshotComplete, STATE } from './core/sync-state';
import { schemaFingerprint } from './core/schema-fingerprint';
import { SyncClient } from './core/sync-client';
import { setDownloading } from './loading-guard';
import { ensureOverflowPrefix, grantLease, refillLeases } from './core/lease';
import { onLeaseLow } from './core/lease-signal';
import { CloudError, LeaseRequest, LeaseResponse, LeaseTransport, FeedRequest, FeedResponse, PullTransport, PushResult, RowsRequestItem, RowsResponse, SyncBatch, SyncRunResult, SyncTransport } from './core/types';

/** Batches bigger than this many characters are sent compressed. */
const COMPRESS_OVER = 100_000;

/** Cloud endpoints exist only where SYNC_CLOUD_ENABLED=1 (never set on the production website yet). */
export const cloudSyncEnabled = () => process.env.SYNC_CLOUD_ENABLED === '1';
/** Desktop endpoints exist only inside the Electron app, which sets DESKTOP_MODE=1. */
export const desktopMode = () => process.env.DESKTOP_MODE === '1';

/**
 * Both halves of sync behind one service. Neither half is reachable unless its
 * environment flag is set, so deploying this code to the website changes nothing.
 * It uses raw `pg` pools on purpose: the sync tables are outside schema.prisma
 * and the tenant-scoping extension, and the log has to see real rows, not
 * what Prisma was asked to write.
 */
@Injectable()
export class SyncService implements OnModuleDestroy {
  private readonly logger = new Logger(SyncService.name);
  private cloudPool?: Pool;
  private localPool?: Pool;
  private scheduler?: SyncScheduler;
  private downloading?: Promise<Awaited<ReturnType<SyncService["download"]>>>;
  /** A numbering block running low asks for a cycle (which tops the blocks up when online). */
  private stopLeaseWatch = onLeaseLow(() => {
    if (desktopMode()) this.autoSync().trigger();
  });

  constructor(@Optional() private offlineAuth?: OfflineAuthService) {}

  onModuleDestroy() {
    this.stopLeaseWatch();
    this.scheduler?.dispose();
    void this.cloudPool?.end();
    void this.localPool?.end();
  }

  /**
   * An idle connection the server drops is reported as an 'error' event on the pool. With no
   * listener, Node treats that as fatal and takes down every request the process is serving.
   * The pool has already discarded the connection, so logging it is all there is to do.
   */
  private openPool(connectionString: string | undefined): Pool {
    const pool = new Pool({ connectionString, max: 4 });
    pool.on('error', (e) => this.logger.warn(`Sync database connection dropped: ${e.message}`));
    return pool;
  }

  /* ------------------------------ cloud side ------------------------------ */

  private cloud(): Pool {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    const url = process.env.SYNC_CLOUD_DATABASE_URL ?? process.env.DIRECT_URL;
    if (!url) throw new Error('SYNC_CLOUD_DATABASE_URL is not set');
    return (this.cloudPool ??= this.openPool(url));
  }

  /** Daily: drop change history past its keeping time. Nothing to do where desktop sync is off. */
  async cloudPrune(): Promise<number> {
    return cloudSyncEnabled() ? pruneFeed(this.cloud()) : 0;
  }

  cloudSchema() {
    return schemaFingerprint(this.cloud());
  }

  cloudApplied(tenantId: string, ids: string[]) {
    return appliedBatchIds(this.cloud(), tenantId, ids);
  }

  cloudPush(tenantId: string, batch: SyncBatch): Promise<PushResult> {
    return applyBatch(this.cloud(), tenantId, batch);
  }

  /** One store's data as of one instant, as NDJSON lines (see core/snapshot.ts). */
  cloudSnapshot(tenantId: string): AsyncGenerator<string> {
    return new SnapshotService(this.cloud()).stream(tenantId);
  }

  cloudFeed(tenantId: string, req: FeedRequest): Promise<FeedResponse> {
    return readFeed(this.cloud(), tenantId, req);
  }

  /** Reserve blocks of document numbers for a desktop (see core/lease.ts). */
  cloudLease(tenantId: string, req: LeaseRequest): Promise<LeaseResponse> {
    return grantLease(this.cloud(), tenantId, req);
  }

  cloudFile(name: string, body?: Buffer) {
    return receiveFile(new StorageService(), name, body);
  }

  cloudRows(tenantId: string, items: RowsRequestItem[]): Promise<RowsResponse> {
    return readRows(this.cloud(), tenantId, items);
  }

  /* ----------------------------- desktop side ----------------------------- */

  private local(): Pool {
    if (!desktopMode()) throw new NotFoundException();
    return (this.localPool ??= this.openPool(process.env.DATABASE_URL));
  }

  private async deviceId(): Promise<string> {
    const db = this.local();
    const found = await db.query(`SELECT "value" FROM "SyncState" WHERE "key" = 'deviceId'`);
    if (found.rows[0]) return found.rows[0].value as string;
    const id = randomUUID();
    await db.query(`INSERT INTO "SyncState" ("key","value") VALUES ('deviceId',$1) ON CONFLICT ("key") DO NOTHING`, [id]);
    const stored = (await db.query(`SELECT "value" FROM "SyncState" WHERE "key" = 'deviceId'`)).rows[0].value as string;
    await ensureOverflowPrefix(db, stored); // assigned together with the id, so it never changes later
    return stored;
  }

  /**
   * A PC holds one store. Signing in with another store's account must not sync: its rows would be mixed
   * in, this store's changes skipped, and this store's unsent work sent under the wrong account.
   */
  async assertSameStore(tenantId: string | null | undefined) {
    const db = this.local();
    const held =
      (await getState(db, [STATE.snapshotTenant]))[STATE.snapshotTenant] ??
      ((await db.query(`SELECT "tenantId" FROM "SyncChange" WHERE "tenantId" IS NOT NULL LIMIT 1`)).rows[0]?.tenantId as string | undefined);
    if (held && tenantId !== held) {
      throw new ForbiddenException("This computer holds another store's data. Sign in with that store's account to sync");
    }
  }

  /** Talks to the cloud API with the signed-in user's own token, so the cloud checks the tenant itself. */
  private http(authorization: string | undefined): SyncTransport & PullTransport & LeaseTransport & FileTransport {
    const base = process.env.SYNC_CLOUD_URL;
    if (!base) throw new Error('SYNC_CLOUD_URL is not set');
    const request = (path: string, init?: RequestInit, timeoutMs = 30_000, extra?: Record<string, string>) =>
      fetch(`${base.replace(/\/$/, '')}/api/sync/${path}`, {
        ...init,
        // A form sets its own content type, with the boundary between its parts.
        headers: { ...(init?.body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...(authorization ? { authorization } : {}), ...extra },
        signal: AbortSignal.timeout(timeoutMs),
      });
    const call = async <T>(path: string, init?: RequestInit, extra?: Record<string, string>, timeoutMs?: number): Promise<T> => {
      const res = await request(path, init, timeoutMs, extra);
      if (res.status === 410) throw new FeedExpiredError();
      if (!res.ok) throw new CloudError(res.status);
      // The API wraps every reply as { success, data } (ResponseInterceptor); unwrap it.
      const body = (await res.json()) as { success?: boolean; data?: T };
      if (body && body.success === true && 'data' in body) return body.data as T;
      throw new Error('cloud answered with an unexpected shape');
    };
    const post = <T>(path: string, body: unknown) => call<T>(path, { method: 'POST', body: JSON.stringify(body) });
    return {
      schema: async () => (await call<{ fingerprint: string }>('schema')).fingerprint,
      applied: async (ids) => (await call<{ applied: string[] }>('applied', { method: 'POST', body: JSON.stringify({ ids }) })).applied,
      // A large receiving is one batch that cannot be split: compressed, it fits in one request.
      push: (batch) => {
        const body = JSON.stringify(batch);
        return call<PushResult>(
          'push',
          { method: 'POST', body: body.length > COMPRESS_OVER ? gzipSync(body) : body },
          body.length > COMPRESS_OVER ? { 'content-encoding': 'gzip' } : undefined,
        );
      },
      sendFile: (name, body) => {
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(body)]), name);
        return call<{ url: string }>('file', { method: 'POST', body: form }, undefined, 5 * 60_000);
      },
      feed: (req) => post<FeedResponse>('feed', req),
      rows: async (items) => (await post<{ rows: RowsResponse }>('rows', { items })).rows,
      lease: (req) => post<LeaseResponse>('lease', req),
      // The snapshot is a raw NDJSON stream (not wrapped), read line by line as it arrives.
      snapshot: async function* () {
        const res = await request('snapshot', undefined, 30 * 60_000);
        if (!res.ok || !res.body) throw new CloudError(res.status);
        const decoder = new TextDecoder();
        let rest = '';
        for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
          rest += decoder.decode(part, { stream: true });
          let nl: number;
          while ((nl = rest.indexOf('\n')) >= 0) {
            yield rest.slice(0, nl);
            rest = rest.slice(nl + 1);
          }
        }
        if (rest.trim()) yield rest;
      },
    };
  }

  async status() {
    const db = this.local();
    const [pending, parked, fingerprint] = await Promise.all([
      db.query(`SELECT count(*)::int n FROM "SyncChange" WHERE status = 'PENDING'`),
      db.query(`SELECT count(*)::int n FROM "SyncChange" WHERE status = 'PARKED'`),
      schemaFingerprint(db),
    ]);
    const deferred = await db.query(`SELECT count(*)::int n FROM "SyncPullDeferred"`);
    const conflicts = await db.query(`SELECT count(DISTINCT "txid")::int n FROM "SyncChange" WHERE status = 'PARKED'`);
    const auto = this.autoSync().state();
    return {
      desktop: true,
      pending: pending.rows[0].n as number,
      parked: parked.rows[0].n as number,
      conflicts: conflicts.rows[0].n as number,
      fingerprint,
      snapshotComplete: await snapshotComplete(db),
      expired: (await getState(db, [STATE.snapshotError]))[STATE.snapshotError] === 'EXPIRED',
      deferred: deferred.rows[0].n as number,
      auto: { state: auto.state, lastAt: auto.lastAt, outcome: auto.last?.outcome ?? null, error: auto.last?.error ?? null },
    };
  }

  /**
   * The one place automatic and manual syncing both go through, so a cycle can never overlap another one
   * (a second window, a double click, a reconnect during a manual sync). It remembers the newest token, since
   * a cycle may start minutes after the trigger.
   */
  private autoSync(): SyncScheduler {
    return (this.scheduler ??= new SyncScheduler(
      async (authorization): Promise<CycleReport> => {
        const files = new StorageService();
        const report = await runCycle(this.local(), this.http(authorization), await this.deviceId(), (name) => files.get(`uploads/${name}`));
        // Reaching the cloud proves we are online: a good moment to re-check remembered offline sign-ins with Supabase.
        if (report.outcome === 'OK') void this.offlineAuth?.revalidateQuietly();
        return report;
      },
      { debounceMs: Number(process.env.SYNC_DEBOUNCE_MS ?? 3000), maxWaitMs: Number(process.env.SYNC_MAX_WAIT_MS ?? 15000) },
    ));
  }

  /** "Something suggests syncing is worthwhile" (back online, a timer). Returns at once; the cycle starts after the debounce. */
  trigger(authorization: string | undefined) {
    this.local();
    const s = this.autoSync();
    s.trigger(authorization);
    return s.state().state;
  }

  /** The Sync button: push, then pull, now. Joins a cycle that is already running. Answers with the push result. */
  async run(authorization: string | undefined): Promise<SyncRunResult> {
    this.local();
    const report = await this.autoSync().now(authorization);
    const detail = report.detail as CycleDetail | undefined;
    return detail?.push ?? { status: 'OFFLINE', error: report.error ?? 'sync did not run' };
  }

  /** First-time copy of this store from the cloud (see core/snapshot-loader.ts). Refuses while changes are unsent. */
  bootstrap(authorization: string | undefined) {
    // A second click or window joins the download that is already running.
    return (this.downloading ??= this.autoSync()
      .exclusive(async () => {
        setDownloading(true);
        try {
          return await this.download(authorization);
        } finally {
          setDownloading(false);
        }
      })
      .finally(() => (this.downloading = undefined)));
  }

  private async download(authorization: string | undefined) {
    const transport = this.http(authorization);
    const result = await new SnapshotLoader(this.local(), transport).bootstrap();
    if (result.status !== 'OK') return result;
    // First blocks of document numbers, so the very first offline invoice already has a number. A failure here
    // does not undo the snapshot: the next cycle retries.
    const leases = await refillLeases(this.local(), transport).catch((e: Error) => ({ status: 'OFFLINE' as const, granted: 0, error: e.message }));
    return { ...result, leases };
  }

  /** Bring in what changed in the cloud since the last pull. */
  pull(authorization: string | undefined) {
    return new PullClient(this.local(), this.http(authorization)).pull();
  }

  /* ------------------------------- conflicts ------------------------------- */

  private conflicts(authorization: string | undefined) {
    return new ConflictService(this.local(), this.http(authorization));
  }

  listConflicts(authorization: string | undefined) {
    return this.conflicts(authorization).list();
  }

  async keepCloud(authorization: string | undefined, id: string, withLater = false) {
    const r = await this.conflicts(authorization).keepCloud(id, withLater);
    if (r.status === 'OK') this.trigger(authorization);
    return r;
  }

  async retryConflict(authorization: string | undefined, id: string) {
    const r = await this.conflicts(authorization).retry(id);
    if (r.status === 'OK') this.trigger(authorization);
    return r;
  }
}
