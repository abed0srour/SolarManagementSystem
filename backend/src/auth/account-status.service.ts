import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { runUnscoped } from '../common/tenant-context';
import { SupabaseClaims } from './supabase-claims';
import { assertAccountUsable } from './supabase-token.service';

/** How long an account's state is remembered before it is read again. */
const REMEMBER_MS = 30_000;

/** The expiry date is the last day the store may be used. */
const expired = (at?: Date | null) => !!at && Date.now() > at.getTime() + 24 * 3600 * 1000;

/**
 * The account as it stands now.
 *
 * A token says who someone was when it was issued, up to two hours ago. Whether
 * they are still allowed in, and as what, is read from the database, so a
 * suspension, demotion or deletion takes effect almost at once.
 */
@Injectable()
export class AccountStatusService {
  private readonly cache = new Map<string, { at: number; account: ReturnType<AccountStatusService['read']> }>();

  constructor(private prisma: PrismaService) {}

  /** The token's claims brought up to date; refuses an account that may no longer sign in. */
  async refresh(claims: SupabaseClaims): Promise<SupabaseClaims> {
    // The desktop app works from its own copy of the data, which may not hold this account yet.
    if (process.env.DESKTOP_MODE === '1') return claims;

    const account = await this.current(claims.sub);
    if (!account) throw new UnauthorizedException('This account no longer exists');

    const { tenant } = account;
    const fresh: SupabaseClaims = {
      ...claims,
      role: account.role,
      tenant_id: account.tenantId,
      app_role: account.appRole,
      permissions: account.permissions,
      is_active: account.isActive,
      // The same rules the token hook applies.
      tenant_status:
        account.role === 'super_admin'
          ? 'PLATFORM'
          : !tenant
            ? 'MISSING'
            : tenant.deletedAt
              ? 'ARCHIVED'
              : expired(tenant.expiresAt)
                ? 'EXPIRED'
                : tenant.status,
    };
    assertAccountUsable(fresh);
    return fresh;
  }

  /** Read this account again on its next request. */
  forget(userId: string): void {
    this.cache.delete(userId);
  }

  private current(userId: string) {
    const known = this.cache.get(userId);
    if (known && Date.now() - known.at < REMEMBER_MS) return known.account;
    const account = this.read(userId);
    this.cache.set(userId, { at: Date.now(), account });
    // A failed read is not an answer, so it is not remembered.
    account.catch(() => this.cache.delete(userId));
    return account;
  }

  private read(userId: string) {
    return runUnscoped(() =>
      this.prisma.profile.findUnique({
        where: { id: userId },
        select: {
          role: true,
          appRole: true,
          permissions: true,
          isActive: true,
          tenantId: true,
          tenant: { select: { status: true, deletedAt: true, expiresAt: true } },
        },
      }),
    );
  }
}
