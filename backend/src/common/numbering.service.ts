import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { requireTenantId } from './tenant-context';
import { LEASE_LOW, Queryable, takeNumber } from '../sync/core/lease';
import { emitLeaseLow } from '../sync/core/lease-signal';

/** The Electron app sets this. Numbers then come from blocks reserved while online (see sync/core/lease.ts). */
const desktopMode = () => process.env.DESKTOP_MODE === '1';

/** Lets the lease code (plain SQL) run on whatever Prisma client or transaction the caller is using. */
const viaPrisma = (db: Prisma.TransactionClient): Queryable => ({
  query: async (sql, params = []) => ({ rows: (await db.$queryRawUnsafe(sql, ...params)) as any[] }),
});

@Injectable()
export class NumberingService {
  constructor(private prisma: PrismaService) {}

  /**
   * Atomically get the next document number for an entity (e.g. INV-00042).
   *
   * Counters are per store: two tenants each run their own INV-00001, and
   * neither can see or advance the other one. The compound key is spelled out
   * rather than left to the scoping extension because `update` needs a complete
   * unique key up front — `entity` alone stopped being unique the moment there
   * was more than one store.
   *
   * On the desktop there may be no cloud, so the number is taken from a block reserved earlier, inside the
   * caller's transaction: if the document fails to save, the number is not used up.
   */
  async next(entity: string, tx?: Prisma.TransactionClient): Promise<string> {
    const tenantId = requireTenantId();
    if (desktopMode()) {
      const take = async (db: Prisma.TransactionClient) => takeNumber(viaPrisma(db), tenantId, entity);
      const taken = tx ? await take(tx) : await this.prisma.$transaction((t) => take(t));
      if (taken.remaining <= LEASE_LOW) emitLeaseLow(); // ask for a refill; it happens at the next online moment
      return taken.number;
    }
    const db = tx ?? this.prisma;
    const seq = await db.numberSequence.update({
      where: { tenantId_entity: { tenantId, entity } },
      data: { nextNumber: { increment: 1 } },
    });
    const n = seq.nextNumber - 1;
    return `${seq.prefix}${String(n).padStart(seq.padding, '0')}`;
  }
}
