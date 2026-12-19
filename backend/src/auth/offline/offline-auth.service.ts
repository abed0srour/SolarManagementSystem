import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { normaliseClaims, SupabaseClaims } from '../supabase-claims';
import {
  enroll,
  GatewayRejected,
  GrantResult,
  isOfflineToken,
  login,
  OfflineAuthError,
  OfflineConfig,
  OfflineSession,
  parseVaultKey,
  renew,
  revalidate,
  SupabaseGateway,
  verifyOfflineToken,
} from './offline-core';

const REVALIDATE_EVERY_MS = 10 * 60 * 1000;

/** Talks to Supabase Auth directly, as this device. A "no" from Supabase is GatewayRejected; anything else is "could not reach it". */
export class SupabaseHttpGateway implements SupabaseGateway {
  signIn(email: string, password: string) {
    return this.grant('password', { email, password });
  }
  refresh(refreshToken: string) {
    return this.grant('refresh_token', { refresh_token: refreshToken });
  }

  private async grant(type: 'password' | 'refresh_token', body: Record<string, string>): Promise<GrantResult> {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_ANON_KEY;
    if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_ANON_KEY are not set');
    const res = await fetch(`${url.replace(/\/$/, '')}/auth/v1/token?grant_type=${type}`, {
      method: 'POST',
      headers: { apikey: key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    // 429 and 5xx are "try later", not "this account is no good".
    if ([400, 401, 403, 422].includes(res.status)) throw new GatewayRejected(`supabase said ${res.status}`);
    if (!res.ok) throw new Error(`supabase answered ${res.status}`);
    const j = (await res.json()) as { access_token?: string; refresh_token?: string };
    if (!j.access_token || !j.refresh_token) throw new Error('unexpected answer from supabase');
    // The token came straight from Supabase over TLS in answer to our own request, so it is read, not re-verified.
    const payload = JSON.parse(Buffer.from(j.access_token.split('.')[1], 'base64url').toString('utf8'));
    return { refreshToken: j.refresh_token, claims: normaliseClaims(payload) };
  }
}

/** Desktop-only. Does nothing (and is never reachable) unless DESKTOP_MODE=1. */
@Injectable()
export class OfflineAuthService implements OnModuleDestroy {
  private readonly logger = new Logger(OfflineAuthService.name);
  private pool?: Pool;
  private lastRevalidate = 0;
  gateway: SupabaseGateway = new SupabaseHttpGateway();

  onModuleDestroy() {
    void this.pool?.end();
  }

  get enabled() {
    return process.env.DESKTOP_MODE === '1';
  }

  private db(): Pool {
    return (this.pool ??= new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }));
  }

  private cfg(): OfflineConfig {
    const vaultKey = parseVaultKey(process.env.DESKTOP_VAULT_KEY);
    if (!vaultKey) throw new OfflineAuthError('NOT_CONFIGURED', 'Offline sign-in is not available: the device key was not provided.', 503);
    return { vaultKey };
  }

  enroll(user: { id: string; email: string }, password: string) {
    return enroll(this.db(), this.cfg(), this.gateway, { email: user.email, password, expectUserId: user.id });
  }

  login(email: string, password: string): Promise<OfflineSession> {
    return login(this.db(), this.cfg(), { email, password });
  }

  renew(token: string): Promise<OfflineSession> {
    return renew(this.db(), this.cfg(), token);
  }

  isOffline(token: string) {
    return this.enabled && isOfflineToken(token);
  }

  verify(token: string): Promise<SupabaseClaims> {
    return verifyOfflineToken(this.db(), this.cfg(), token);
  }

  revalidateAll() {
    this.lastRevalidate = Date.now();
    return revalidate(this.db(), this.cfg(), this.gateway);
  }

  /** Called after every sync cycle that reached the cloud. At most once per 10 minutes, and never an error to the caller. */
  async revalidateQuietly(): Promise<void> {
    if (!this.enabled || Date.now() - this.lastRevalidate < REVALIDATE_EVERY_MS) return;
    try {
      const done = await this.revalidateAll();
      if (done.some((d) => d.status === 'NETWORK')) this.lastRevalidate = 0; // try again next cycle
      for (const d of done) if (d.status === 'REVOKED') this.logger.warn(`Offline sign-in turned off for ${d.email}: Supabase no longer accepts the account.`);
    } catch (e) {
      this.lastRevalidate = 0;
      this.logger.warn(`Offline sign-in re-check failed: ${(e as Error).message}`);
    }
  }
}
