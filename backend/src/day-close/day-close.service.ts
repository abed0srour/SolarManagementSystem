import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { businessDay, endOfBusinessDay, startOfBusinessDay } from '../common/business-day';
import { round2 } from '../common/calc';
import { requireTenantId } from '../common/tenant-context';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';

const shiftDay = (day: string, by: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + by * 86_400_000).toISOString().slice(0, 10);

/**
 * Counting the drawer. A day's expected cash is its opening cash plus what the
 * cash report says went in and out, plus what was moved by hand. Nothing else in
 * the system waits for a day to be closed.
 */
@Injectable()
export class DayCloseService {
  constructor(private prisma: PrismaService, private reports: ReportsService, private audit: AuditService) {}

  async get(day?: string) {
    const d = this.checkDay(day);
    const [close, previous, flow, movements, history] = await Promise.all([
      this.prisma.cashClose.findFirst({ where: { day: d } }),
      this.prisma.cashClose.findFirst({ where: { day: { lt: d } }, orderBy: { day: 'desc' } }),
      this.flow(d, d),
      this.prisma.cashMovement.findMany({ where: this.movedBetween(d, d), orderBy: { movedAt: 'asc' } }),
      this.prisma.cashClose.findMany({ orderBy: { day: 'desc' }, take: 30 }),
    ]);
    return { day: d, ...flow, carried: await this.carried(previous, d), close, movements, history };
  }

  async save(userId: string, dto: { day?: string; openingCash: number; countedCash: number; note?: string }) {
    const d = this.checkDay(dto.day);
    const previous = await this.prisma.cashClose.findFirst({ where: { day: { lt: d } }, orderBy: { day: 'desc' } });
    const data = {
      day: d,
      openingCash: round2(dto.openingCash),
      countedCash: round2(dto.countedCash),
      carriedCash: await this.carried(previous, d),
      ...(await this.flow(d, d)),
      note: dto.note || null,
    };
    const id = `close-${requireTenantId()}-${d}`;
    const existing = await this.prisma.cashClose.findFirst({ where: { id } });
    const close = existing
      ? await this.prisma.cashClose.update({ where: { id }, data })
      : await this.prisma.cashClose.create({ data: { ...data, id, createdById: userId } });
    await this.audit.log(userId, existing ? 'UPDATE' : 'CREATE', 'CashClose', id, { day: d, counted: data.countedCash });
    return close;
  }

  async addMovement(userId: string, dto: { requestId: string; day?: string; amount: number; note?: string }) {
    const d = this.checkDay(dto.day);
    const amount = round2(dto.amount);
    if (!amount) throw new BadRequestException('Amount must not be zero');
    // Sent again after a lost reply: the first one stands.
    const made = await this.prisma.cashMovement.findFirst({ where: { id: dto.requestId } });
    if (made) return made;
    // A movement added to a past day is put at its middle.
    const movedAt = d === businessDay(new Date()) ? new Date() : new Date(startOfBusinessDay(d).getTime() + 12 * 3600_000);
    const movement = await this.prisma.cashMovement.create({
      data: { id: dto.requestId, amount, note: dto.note || null, movedAt, createdById: userId },
    });
    await this.audit.log(userId, 'CREATE', 'CashMovement', movement.id, { amount });
    return movement;
  }

  async removeMovement(userId: string, id: string) {
    const removed = await this.prisma.cashMovement.updateMany({
      where: { id, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (!removed.count) throw new NotFoundException('Cash movement not found');
    await this.audit.log(userId, 'DELETE', 'CashMovement', id);
    return { ok: true };
  }

  private checkDay(day?: string) {
    const today = businessDay(new Date());
    if (!day) return today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(startOfBusinessDay(day).getTime())) {
      throw new BadRequestException('Invalid day');
    }
    if (day > today) throw new BadRequestException('That day has not come yet');
    return day;
  }

  private movedBetween(from: string, to: string) {
    return { deletedAt: null, movedAt: { gte: startOfBusinessDay(from), lte: endOfBusinessDay(to) } };
  }

  /** Cash in and out of the drawer over whole days. */
  private async flow(from: string, to: string) {
    const [report, moved] = await Promise.all([
      this.reports.cashFlow(from, to),
      this.prisma.cashMovement.findMany({ where: this.movedBetween(from, to), select: { amount: true } }),
    ]);
    let cashIn = report.totalIn;
    let cashOut = report.totalOut;
    for (const m of moved) {
      const amount = Number(m.amount);
      if (amount > 0) cashIn = round2(cashIn + amount);
      else cashOut = round2(cashOut - amount);
    }
    return { cashIn, cashOut };
  }

  /**
   * What should be in the drawer as `day` opens: the last count, plus what moved
   * on that day after it was counted, plus the days since that were not closed.
   */
  private async carried(
    previous: { day: string; countedCash: unknown; cashIn: unknown; cashOut: unknown } | null,
    day: string,
  ) {
    if (!previous) return null;
    const net = (f: { cashIn: number; cashOut: number }) => f.cashIn - f.cashOut;
    const then = await this.flow(previous.day, previous.day);
    let carried = Number(previous.countedCash) + net(then) - (Number(previous.cashIn) - Number(previous.cashOut));
    const first = shiftDay(previous.day, 1);
    const last = shiftDay(day, -1);
    if (first <= last) carried += net(await this.flow(first, last));
    return round2(carried);
  }
}
