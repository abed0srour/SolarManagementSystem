import { businessDay, startOfBusinessDay } from '../common/business-day';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantSweepService } from '../common/tenant-sweep.service';
import { isDesktop } from '../common/runtime';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private prisma: PrismaService,
    private sweep: TenantSweepService,
  ) {}

  findAll(query: { unreadOnly?: string; page?: number; pageSize?: number }, types?: NotificationType[]) {
    const visible = types ? { type: { in: types } } : {};
    const where = { ...visible, ...(query.unreadOnly === 'true' ? { isRead: false } : {}) };
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 30, 200);
    const totalPromise = this.prisma.notification.count({ where });
    return this.prisma.notification
      .findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize })
      .then(async (items) => ({
        items,
        total: await totalPromise,
        unread: await this.prisma.notification.count({ where: { ...visible, isRead: false } }),
        page,
        pageSize,
      }));
  }

  markRead(id: string, types?: NotificationType[]) {
    return this.prisma.notification.update({ where: { id, ...(types ? { type: { in: types } } : {}) }, data: { isRead: true } });
  }

  async markAllRead(types?: NotificationType[]) {
    await this.prisma.notification.updateMany({ where: { isRead: false, ...(types ? { type: { in: types } } : {}) }, data: { isRead: true } });
    return { success: true };
  }

  async deleteNotification(id: string) {
    await this.prisma.notification.deleteMany({ where: { id } });
    return { success: true };
  }

  async clearAll() {
    await this.prisma.notification.deleteMany({});
    return { success: true };
  }

  /**
   * Make the stored notifications for one (type, entity) match the conditions
   * that are true right now.
   *
   * Creates what is missing, deletes what no longer applies, and leaves
   * everything else alone — including alerts the user has already read. That
   * last part is the point: deduping on `isRead` meant a seen alert was
   * recreated on the next run while its condition still held.
   *
   * Deleting on resolution is what keeps recurrence working. A product that
   * goes low, is acknowledged, is restocked and later goes low again gets a
   * fresh notification, because the row was cleared in between.
   */
  async syncNotifications(
    type: NotificationType,
    entity: string,
    active: { id: string; message: string }[],
  ) {
    const activeIds = active.map((a) => a.id);

    await this.prisma.notification.deleteMany({
      where: { type, entity, ...(activeIds.length ? { entityId: { notIn: activeIds } } : {}) },
    });
    if (!activeIds.length) return;

    const existing = await this.prisma.notification.findMany({
      where: { type, entity, entityId: { in: activeIds } },
      select: { entityId: true },
    });
    const known = new Set(existing.map((e) => e.entityId));
    const missing = active.filter((a) => !known.has(a.id));
    if (missing.length) {
      await this.prisma.notification.createMany({
        data: missing.map((a) => ({ type, entity, entityId: a.id, message: a.message })),
      });
    }
  }

  /**
   * Hourly checks, once per store.
   *
   * "Low stock" and "overdue payment" are questions about one store, not about
   * the platform — so the sweep runs each pass inside that store's own scope
   * rather than querying across all of them and mislabelling the results.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async runChecks() {
    return this.sweep.forEachActiveTenant('Notification checks', async () => {
      await this.checkLowStock();
      await this.checkOverduePayments();
      await this.checkExpiringQuotations();
      await this.checkExpiringWarranties();
      await this.checkShelfLife();
    });
  }

  async checkLowStock() {
    const products = await this.prisma.product.findMany({
      where: { isActive: true, isService: false },
      select: { id: true, name: true, sku: true, lowStockThreshold: true, stockLevels: { select: { quantity: true } } },
    });
    const low = products.flatMap((p) => {
      const qty = p.stockLevels.reduce((s, l) => s + Number(l.quantity), 0);
      return qty <= p.lowStockThreshold
        ? [{ id: p.id, message: `Low stock: ${p.name} [${p.sku}] — ${qty} left (threshold ${p.lowStockThreshold})` }]
        : [];
    });
    await this.syncNotifications('LOW_STOCK', 'Product', low);
  }

  async checkOverduePayments() {
    const now = new Date();
    // The desktop only raises the alerts. Marking statuses is left to the cloud, so a copy that has
    // been offline does not write over what happened there.
    const mark = !isDesktop();
    // Overdue invoices, including those already marked: their alert stays until they are settled.
    const overdue = await this.prisma.invoice.findMany({ relationLoadStrategy: 'join',
      where: { deletedAt: null, status: { in: ['UNPAID', 'PARTIALLY_PAID', 'OVERDUE'] }, dueDate: { lt: now } },
      include: { client: { select: { name: true } }, supplier: { select: { name: true } } },
    });
    for (const inv of overdue) {
      if (!mark || inv.status === 'OVERDUE') continue;
      await this.prisma.invoice.update({ where: { id: inv.id }, data: { status: 'OVERDUE' } });
    }
    await this.syncNotifications(
      'PAYMENT_OVERDUE',
      'Invoice',
      overdue.map((inv) => ({
        id: inv.id,
        message: `Invoice ${inv.number} (${inv.client?.name ?? inv.supplier?.name ?? ''}) is overdue — balance ${(Number(inv.total) - Number(inv.paidAmount)).toFixed(2)}`,
      })),
    );
    // Overdue installments
    const schedules = await this.prisma.paymentSchedule.findMany({ relationLoadStrategy: 'join',
      where: { status: { in: ['PENDING', 'OVERDUE'] }, dueDate: { lt: now }, invoice: { deletedAt: null, status: { not: 'CANCELLED' } } },
      include: { invoice: { include: { client: { select: { name: true } } } } },
    });
    for (const sched of schedules) {
      if (!mark || sched.status === 'OVERDUE') continue;
      await this.prisma.paymentSchedule.update({ where: { id: sched.id }, data: { status: 'OVERDUE' } });
    }
    await this.syncNotifications(
      'PAYMENT_OVERDUE',
      'PaymentSchedule',
      schedules.map((sched) => ({
        id: sched.id,
        message: `Installment ${sched.installmentNo} of invoice ${sched.invoice.number} (${sched.invoice.client?.name ?? ''}) is overdue — ${Number(sched.amount).toFixed(2)}`,
      })),
    );
    // Due within 3 days
    const soon = new Date(now.getTime() + 3 * 24 * 3600 * 1000);
    const dueSoon = await this.prisma.paymentSchedule.findMany({ relationLoadStrategy: 'join',
      where: { status: 'PENDING', dueDate: { gte: now, lte: soon }, invoice: { deletedAt: null } },
      include: { invoice: { include: { client: { select: { name: true } } } } },
    });
    await this.syncNotifications(
      'PAYMENT_DUE',
      'PaymentSchedule',
      dueSoon.map((sched) => ({
        id: sched.id,
        message: `Installment ${sched.installmentNo} of invoice ${sched.invoice.number} (${sched.invoice.client?.name ?? ''}) due ${sched.dueDate.toISOString().slice(0, 10)}`,
      })),
    );
  }

  async checkExpiringQuotations() {
    const now = new Date();
    const soon = new Date(now.getTime() + 3 * 24 * 3600 * 1000);
    const expiring = await this.prisma.quotation.findMany({ relationLoadStrategy: 'join',
      // Good until the end of its last day, so that day still counts as ahead.
      where: { status: 'SENT', validUntil: { gte: startOfBusinessDay(businessDay(now)), lte: soon } },
      include: { client: { select: { name: true } } },
    });
    await this.syncNotifications(
      'QUOTATION_EXPIRING',
      'Quotation',
      expiring.map((q) => ({
        id: q.id,
        message: `Quotation ${q.number} for ${q.client.name} expires ${q.validUntil!.toISOString().slice(0, 10)}`,
      })),
    );
    // Auto-expire past quotations
    if (isDesktop()) return;
    await this.prisma.quotation.updateMany({
      where: { status: { in: ['DRAFT', 'SENT'] }, validUntil: { lt: startOfBusinessDay(businessDay(now)) } },
      data: { status: 'EXPIRED' },
    });
  }

  async checkExpiringWarranties() {
    const now = new Date();
    const soon = new Date(now.getTime() + 30 * 24 * 3600 * 1000);
    const units = await this.prisma.productUnit.findMany({ relationLoadStrategy: 'join',
      where: { status: 'SOLD', warrantyEndDate: { gte: now, lte: soon } },
      include: { product: { select: { name: true } } },
    });
    await this.syncNotifications(
      'WARRANTY_EXPIRING',
      'ProductUnit',
      units.map((u) => ({
        id: u.id,
        message: `Warranty for ${u.product.name} (SN ${u.serialNumber}) expires ${u.warrantyEndDate!.toISOString().slice(0, 10)}`,
      })),
    );
  }

  /** Lead-acid shelf-life: manufacture date + shelfLifeMonths approaching for units still in stock. */
  async checkShelfLife() {
    const units = await this.prisma.productUnit.findMany({ relationLoadStrategy: 'join',
      where: { status: 'IN_STOCK', manufactureDate: { not: null }, product: { shelfLifeMonths: { not: null } } },
      include: { product: { select: { name: true, shelfLifeMonths: true } } },
    });
    const now = new Date();
    const soonMs = 30 * 24 * 3600 * 1000;
    const expiring = units.flatMap((u) => {
      const expiry = new Date(u.manufactureDate!);
      expiry.setMonth(expiry.getMonth() + (u.product.shelfLifeMonths ?? 0));
      return expiry.getTime() - now.getTime() <= soonMs
        ? [{
            id: u.id,
            message: `Shelf life alert: ${u.product.name} (SN ${u.serialNumber}) expires ${expiry.toISOString().slice(0, 10)} — sell or rotate stock`,
          }]
        : [];
    });
    await this.syncNotifications('SHELF_LIFE_ALERT', 'ProductUnit', expiring);
  }
}
