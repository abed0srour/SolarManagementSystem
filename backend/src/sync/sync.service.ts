import { Injectable, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { applyBatch, appliedBatchIds } from './core/apply';
import { schemaFingerprint } from './core/schema-fingerprint';
import { SyncClient } from './core/sync-client';
import { PushResult, SyncBatch, SyncRunResult, SyncTransport } from './core/types';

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
  private cloudPool?: Pool;
  private localPool?: Pool;

  onModuleDestroy() {
    void this.cloudPool?.end();
    void this.localPool?.end();
  }

  /* ------------------------------ cloud side ------------------------------ */

  private cloud(): Pool {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    const url = process.env.SYNC_CLOUD_DATABASE_URL ?? process.env.DIRECT_URL;
    if (!url) throw new Error('SYNC_CLOUD_DATABASE_URL is not set');
    return (this.cloudPool ??= new Pool({ connectionString: url, max: 4 }));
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

  /* ----------------------------- desktop side ----------------------------- */

  private local(): Pool {
    if (!desktopMode()) throw new NotFoundException();
    return (this.localPool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 4 }));
  }

  private async deviceId(): Promise<string> {
    const db = this.local();
    const found = await db.query(`SELECT "value" FROM "SyncState" WHERE "key" = 'deviceId'`);
    if (found.rows[0]) return found.rows[0].value as string;
    const id = randomUUID();
    await db.query(`INSERT INTO "SyncState" ("key","value") VALUES ('deviceId',$1) ON CONFLICT ("key") DO NOTHING`, [id]);
    return (await db.query(`SELECT "value" FROM "SyncState" WHERE "key" = 'deviceId'`)).rows[0].value as string;
  }

  /** Talks to the cloud API with the signed-in user's own token, so the cloud checks the tenant itself. */
  private http(authorization: string | undefined): SyncTransport {
    const base = process.env.SYNC_CLOUD_URL;
    if (!base) throw new Error('SYNC_CLOUD_URL is not set');
    const call = async <T>(path: string, init?: RequestInit): Promise<T> => {
      const res = await fetch(`${base.replace(/\/$/, '')}/api/sync/${path}`, {
        ...init,
        headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`cloud answered ${res.status}`);
      // The API wraps every reply as { success, data } (ResponseInterceptor); unwrap it.
      const body = (await res.json()) as { success?: boolean; data?: T };
      if (body && body.success === true && 'data' in body) return body.data as T;
      throw new Error('cloud answered with an unexpected shape');
    };
    return {
      schema: async () => (await call<{ fingerprint: string }>('schema')).fingerprint,
      applied: async (ids) => (await call<{ applied: string[] }>('applied', { method: 'POST', body: JSON.stringify({ ids }) })).applied,
      push: (batch) => call<PushResult>('push', { method: 'POST', body: JSON.stringify(batch) }),
    };
  }

  async status() {
    const db = this.local();
    const [pending, parked, fingerprint] = await Promise.all([
      db.query(`SELECT count(*)::int n FROM "SyncChange" WHERE status = 'PENDING'`),
      db.query(`SELECT count(*)::int n FROM "SyncChange" WHERE status = 'PARKED'`),
      schemaFingerprint(db),
    ]);
    return { desktop: true, pending: pending.rows[0].n as number, parked: parked.rows[0].n as number, fingerprint };
  }

  async run(authorization: string | undefined): Promise<SyncRunResult> {
    const client = new SyncClient(this.local(), this.http(authorization), await this.deviceId());
    return client.run();
  }
}
