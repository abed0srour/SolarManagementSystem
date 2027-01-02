import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AttendanceEntry, Prisma, Worker } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { editedDate } from '../common/edited-date';
import { businessDay } from '../common/business-day';
import { AuditService } from '../common/audit.service';
import { round2 } from '../common/calc';
import { isUnused, SafeDeleteResult, UsageReport, usedBy } from '../common/safe-delete';
import type { AttendanceDto, UpdateWorkerDto, WorkerDto } from './workers.controller';

/**
 * The day as typed, at midnight UTC, which is what a `@db.Date` column keeps.
 * Local midnight is the day before on a PC whose clock is ahead of UTC.
 */
function dayOnly(value: string | Date): Date {
  return new Date(new Date(value).toISOString().slice(0, 10));
}

function period(from: string, to: string) {
  if (!from || !to) throw new BadRequestException('Choose a start and an end date');
  return { gte: dayOnly(from), lte: dayOnly(to) };
}

/** What a day is paid at, as the worker stands now. */
function payOf(w: Pick<Worker, 'payBasis' | 'dailyRate' | 'hourlyRate' | 'lateDeductionPerHour'>) {
  return {
    payBasis: w.payBasis,
    payRate: Number((w.payBasis === 'HOURLY' ? w.hourlyRate : w.dailyRate) ?? 0),
    lateRate: Number(w.lateDeductionPerHour ?? 0),
  };
}

@Injectable()
export class WorkersService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  async findAll(query: { search?: string; archived?: string; page?: number; pageSize?: number }) {
    const where: Prisma.WorkerWhereInput =
      query.archived === 'true' ? { deletedAt: { not: null } } : { deletedAt: null };
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { code: { contains: query.search, mode: 'insensitive' } },
        { phone: { contains: query.search, mode: 'insensitive' } },
        { jobTitle: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const [items, total] = await Promise.all([
      this.prisma.worker.findMany({ where, orderBy: { name: 'asc' }, skip: (page - 1) * pageSize, take: pageSize }),
      this.prisma.worker.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }

  async findOne(id: string) {
    const worker = await this.prisma.worker.findUnique({ where: { id } });
    if (!worker) throw new NotFoundException('Worker not found');
    return worker;
  }

  /**
   * Sequential staff code (W-001) so workers are identifiable without a UUID.
   * One above the highest number in use, compared as numbers: as text, W-999
   * sorts after W-1000. Codes typed by hand that are not numbers are ignored.
   */
  private async nextCode(): Promise<string> {
    const rows = await this.prisma.worker.findMany({ where: { code: { startsWith: 'W-' } }, select: { code: true } });
    const highest = rows.reduce((max, { code }) => Math.max(max, Number(/^W-(\d+)$/.exec(code)?.[1] ?? 0)), 0);
    return `W-${String(highest + 1).padStart(3, '0')}`;
  }

  async create(userId: string, data: WorkerDto) {
    const typed = data.code?.trim();
    const add = async () =>
      this.prisma.worker.create({
        data: {
          code: typed || (await this.nextCode()),
          name: data.name,
          phone: data.phone,
          email: data.email,
          jobTitle: data.jobTitle,
          payBasis: data.payBasis ?? 'DAILY',
          dailyRate: data.dailyRate ?? 0,
          hourlyRate: data.hourlyRate ?? 0,
          expectedHoursPerDay: data.expectedHoursPerDay ?? 8,
          lateDeductionPerHour: data.lateDeductionPerHour ?? 0,
          payPeriod: data.payPeriod ?? 'MONTHLY',
          hiredOn: data.hiredOn ? new Date(data.hiredOn) : undefined,
          notes: data.notes,
        },
      });

    let worker: Awaited<ReturnType<typeof add>> | undefined;
    // Two people adding a worker at once can be given the same number; the
    // second one takes the next. A code typed by hand is never changed.
    for (let attempt = 1; !worker; attempt++) {
      try {
        worker = await add();
      } catch (e) {
        if (typed || attempt >= 5 || (e as { code?: string }).code !== 'P2002') throw e;
      }
    }
    await this.audit.log(userId, 'CREATE', 'Worker', worker.id, { name: worker.name, code: worker.code });
    return worker;
  }

  /**
   * A change of pay applies from `payFrom` (today if not given). Days before it
   * keep the pay they had, days from it on take the new one.
   */
  async update(userId: string, id: string, { payFrom, ...data }: UpdateWorkerDto) {
    const today = businessDay(new Date());
    const from = payFrom || today;
    // A day recorded before a future date would already be saved at the new pay.
    if (from > today) throw new BadRequestException('New pay cannot start after today');

    let payChange: { from: string; before: ReturnType<typeof payOf>; after: ReturnType<typeof payOf> } | undefined;
    const worker = await this.prisma.$transaction(async (tx) => {
      const old = await tx.worker.findUnique({ where: { id } });
      if (!old) throw new NotFoundException('Worker not found');
      const updated = await tx.worker.update({
        where: { id },
        data: { ...data, hiredOn: editedDate(data.hiredOn) },
      });
      const before = payOf(old);
      const after = payOf(updated);
      const changed =
        before.payBasis !== after.payBasis || before.payRate !== after.payRate || before.lateRate !== after.lateRate;
      if (changed || payFrom) {
        // Days with no pay saved on them are still at the old one: fix it there first.
        await tx.attendanceEntry.updateMany({ where: { workerId: id, payRate: null }, data: before });
        await tx.attendanceEntry.updateMany({ where: { workerId: id, date: { gte: dayOnly(from) } }, data: after });
        payChange = { from, before, after };
      }
      return updated;
    });
    await this.audit.log(userId, 'UPDATE', 'Worker', id, payChange);
    return worker;
  }

  private async workerUsage(id: string) {
    const attendance = await this.prisma.attendanceEntry.count({ where: { workerId: id } });
    return { attendance };
  }

  async usage(id: string): Promise<UsageReport> {
    const counts = await this.workerUsage(id);
    const used = !isUnused(counts);
    return { used, usedBy: usedBy(counts), archivable: used };
  }

  /** Purge a worker with no attendance history. */
  async remove(userId: string, id: string): Promise<SafeDeleteResult> {
    const worker = await this.prisma.worker.findUnique({ where: { id } });
    if (!worker) throw new NotFoundException('Worker not found');

    const counts = await this.workerUsage(id);
    if (!isUnused(counts)) {
      await this.prisma.worker.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
      await this.audit.log(userId, 'ARCHIVE', 'Worker', id);
      return { success: true, mode: 'ARCHIVED', usedBy: usedBy(counts) };
    }
    await this.prisma.worker.delete({ where: { id } });
    await this.audit.log(userId, 'PURGE', 'Worker', id);
    return { success: true, mode: 'PURGED', usedBy: {} };
  }

  async restore(userId: string, id: string) {
    const worker = await this.prisma.worker.findUnique({ where: { id } });
    if (!worker) throw new NotFoundException('Worker not found');
    if (!worker.deletedAt) return { success: true, alreadyActive: true };
    await this.prisma.worker.update({ where: { id }, data: { deletedAt: null, isActive: true } });
    await this.audit.log(userId, 'RESTORE', 'Worker', id);
    return { success: true, alreadyActive: false };
  }

  // ---- Attendance ----

  attendance(workerId: string, from?: string, to?: string) {
    return this.prisma.attendanceEntry.findMany({
      where: {
        workerId,
        ...(from || to
          ? { date: { ...(from ? { gte: dayOnly(from) } : {}), ...(to ? { lte: dayOnly(to) } : {}) } }
          : {}),
      },
      orderBy: { date: 'desc' },
    });
  }

  /**
   * Record (or correct) one day for one worker.
   *
   * Upsert on the `[workerId, date]` pair: logging the same day twice fixes the
   * entry instead of creating a duplicate that would be paid twice.
   */
  async logAttendance(userId: string, workerId: string, data: AttendanceDto) {
    const worker = await this.prisma.worker.findUnique({ where: { id: workerId } });
    if (!worker) throw new NotFoundException('Worker not found');
    if (!data.date) throw new BadRequestException('A date is required');

    const date = dayOnly(data.date);
    const status = data.status ?? 'PRESENT';
    // An absent day has no hours, whatever the client sent.
    const hoursWorked =
      status === 'PRESENT'
        ? Number(data.hoursWorked ?? worker.expectedHoursPerDay)
        : 0;
    const lateHours = status === 'PRESENT' ? Number(data.lateHours ?? 0) : 0;

    if (hoursWorked < 0 || lateHours < 0) throw new BadRequestException('Hours cannot be negative');

    const payload = {
      status,
      hoursWorked,
      lateHours,
      bonus: Number(data.bonus ?? 0),
      deduction: Number(data.deduction ?? 0),
      notes: data.notes,
    };
    const entry = await this.prisma.attendanceEntry.upsert({
      where: { workerId_date: { workerId, date } },
      // Correcting a day keeps the pay it was first recorded at.
      update: payload,
      create: { workerId, date, ...payload, ...payOf(worker) },
    });
    await this.audit.log(userId, 'LOG_ATTENDANCE', 'Worker', workerId, { date: data.date, status });
    return entry;
  }

  async removeAttendance(userId: string, entryId: string) {
    const entry = await this.prisma.attendanceEntry.delete({ where: { id: entryId } });
    await this.audit.log(userId, 'DELETE_ATTENDANCE', 'Worker', entry.workerId, { date: entry.date });
    return { success: true };
  }

  /**
   * What a worker earned over a period.
   *
   * Daily basis: a present day earns the full daily rate. Hourly basis: hours
   * actually worked × the hourly rate, so a short day pays short automatically.
   * Absent days simply earn nothing — there is no separate "absence penalty",
   * because not paying for a day already is the deduction. Lateness is charged
   * on top only when a `lateDeductionPerHour` is configured, so recording
   * lateness for the record costs nothing unless the business wants it to.
   */
  async payroll(workerId: string, from: string, to: string) {
    const worker = await this.findOne(workerId);
    const entries = await this.prisma.attendanceEntry.findMany({
      where: { workerId, date: period(from, to) },
      orderBy: { date: 'asc' },
    });
    return this.payslip(worker, entries, from, to);
  }

  private payslip(worker: Worker, entries: AttendanceEntry[], from: string, to: string) {
    const current = payOf(worker);

    let daysPresent = 0;
    let daysAbsent = 0;
    let daysLeave = 0;
    let daysHoliday = 0;
    let hoursWorked = 0;
    let lateHours = 0;
    let gross = 0;
    let bonuses = 0;
    let deductions = 0;

    for (const e of entries) {
      const hours = Number(e.hoursWorked);
      const late = Number(e.lateHours);
      bonuses += Number(e.bonus);
      deductions += Number(e.deduction);

      if (e.status === 'PRESENT') {
        daysPresent++;
        hoursWorked += hours;
        lateHours += late;
        // Each day at the pay it was worked at.
        const basis = e.payBasis ?? current.payBasis;
        const rate = Number(e.payRate ?? current.payRate);
        gross += basis === 'HOURLY' ? hours * rate : rate;
        deductions += late * Number(e.lateRate ?? current.lateRate);
      } else if (e.status === 'ABSENT') daysAbsent++;
      else if (e.status === 'LEAVE') daysLeave++;
      else daysHoliday++;
    }

    const net = round2(gross + bonuses - deductions);
    return {
      worker: {
        id: worker.id, code: worker.code, name: worker.name, jobTitle: worker.jobTitle,
        payBasis: worker.payBasis, payPeriod: worker.payPeriod,
        dailyRate: Number(worker.dailyRate),
        hourlyRate: Number(worker.hourlyRate),
        lateDeductionPerHour: current.lateRate,
      },
      period: { from, to },
      totals: {
        daysPresent, daysAbsent, daysLeave, daysHoliday,
        hoursWorked: round2(hoursWorked),
        lateHours: round2(lateHours),
        gross: round2(gross),
        bonuses: round2(bonuses),
        deductions: round2(deductions),
        // Never hand back a negative payslip — deductions are capped at what
        // was earned, and the overflow is surfaced instead of silently applied.
        net: Math.max(0, net),
        unappliedDeduction: net < 0 ? round2(-net) : 0,
      },
      entries,
    };
  }

  /** Settlement summary across every active worker, for a weekly or monthly run. */
  async payrollSummary(from: string, to: string, payPeriod?: string) {
    const workers = await this.prisma.worker.findMany({
      where: { deletedAt: null, isActive: true, ...(payPeriod ? { payPeriod: payPeriod as any } : {}) },
      orderBy: { name: 'asc' },
    });
    const entries = await this.prisma.attendanceEntry.findMany({
      where: { workerId: { in: workers.map((w) => w.id) }, date: period(from, to) },
      orderBy: { date: 'asc' },
    });
    const byWorker = new Map<string, AttendanceEntry[]>();
    for (const e of entries) byWorker.set(e.workerId, [...(byWorker.get(e.workerId) ?? []), e]);
    const rows = workers.map((w) => this.payslip(w, byWorker.get(w.id) ?? [], from, to));
    return {
      period: { from, to },
      rows: rows.map((r) => ({ ...r.worker, ...r.totals })),
      grandTotal: round2(rows.reduce((s, r) => s + r.totals.net, 0)),
    };
  }
}
