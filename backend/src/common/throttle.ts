import { Injectable } from '@nestjs/common';
import { ThrottlerGuard, ThrottlerModuleOptions } from '@nestjs/throttler';

/** Counted per route, per signed-in user. Each running copy of the server keeps its own count. */
export const THROTTLE_OPTIONS: ThrottlerModuleOptions = {
  throttlers: [{ ttl: 60_000, limit: 300 }],
  errorMessage: 'Too many requests. Wait a minute and try again.',
};

/** For routes that read or rewrite a whole store: backups and restores. */
export const HEAVY_LIMIT = { default: { ttl: 60_000, limit: 10 } };
export const EXPORT_LIMIT = { default: { ttl: 60_000, limit: 30 } };

/**
 * Must run after JwtAuthGuard, which sets request.user. By address alone,
 * everyone behind the frontend's proxy shares one count; only requests that
 * need no sign-in are counted that way.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    return req.user?.id ?? req.ip;
  }
}
