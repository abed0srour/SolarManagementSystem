import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { isUnused, SafeDeleteResult, UsageReport, usedBy } from '../common/safe-delete';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { round2 } from '../common/calc';
import { dateRange, dateWhere } from '../common/date-range';
import type { ClientDto, UpdateClientDto } from './clients.controller';

@Injectable()
export class ClientsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private pdfService: InvoicePdfService,
  ) {}

  /**
   * What each client still owes, with refunds taken off.
   *
   * A refund gives part of a sale back, so the invoice is worth less than it
   * billed. Each invoice is measured on its own (billed - refunded - paid,
   * never below zero). Rejected and deleted refunds do not count.
   */
  private async outstandingByClient(clientIds: string[]) {
    const result = new Map<string, number>();
    if (!clientIds.length) return result;
    const invoices = await this.prisma.invoice.findMany({
      where: { clientId: { in: clientIds }, type: 'SALE', status: { notIn: ['CANCELLED', 'PAID'] }, deletedAt: null },
      select: { id: true, clientId: true, total: true, paidAmount: true },
    });
    const refunds = invoices.length
      ? await this.prisma.refund.groupBy({
          by: ['invoiceId'],
          where: { invoiceId: { in: invoices.map((i) => i.id) }, deletedAt: null, status: 'COMPLETED' },
          _sum: { totalAmount: true },
        })
      : [];
    const refunded = new Map(refunds.map((r) => [r.invoiceId, Number(r._sum.totalAmount ?? 0)]));
    for (const i of invoices) {
      if (!i.clientId) continue;
      const owed = Math.max(0, Number(i.total) - (refunded.get(i.id) ?? 0) - Number(i.paidAmount));
      result.set(i.clientId, (result.get(i.clientId) ?? 0) + owed);
    }
    for (const [k, v] of result) result.set(k, round2(v));
    return result;
  }

  async getStatementData(id: string, options: { mode?: 'FULL' | 'PAYMENTS'; startDate?: Date; endDate?: Date } = {}) {
    return this.pdfService.getClientStatementData(id, options);
  }

  async generateStatementPdf(id: string, options: { mode?: 'FULL' | 'PAYMENTS'; startDate?: Date; endDate?: Date } = {}) {
    return this.pdfService.clientStatement(id, options);
  }


  async findAll(query: { search?: string; type?: string; tier?: string; sortBy?: string; sortDir?: string; page?: number; pageSize?: number; archived?: string }) {
    // `archived=true` shows the archive instead of the active list — the
    // same query, with the soft-delete filter inverted.
    const where: Prisma.ClientWhereInput = query.archived === 'true' ? { deletedAt: { not: null } } : { deletedAt: null };
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
        { phone: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.type) where.type = query.type as any;
    if (query.tier) where.tier = query.tier as any;
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const sortDir: 'asc' | 'desc' = query.sortDir === 'asc' ? 'asc' : 'desc';

    /** balance = everything billed (non-cancelled sale invoices); paid; remaining = balance - paid */
    const statsFor = async (ids: string[]) => {
      const grouped = await this.prisma.invoice.groupBy({
        by: ['clientId'],
        where: { clientId: { in: ids }, type: 'SALE', status: { not: 'CANCELLED' }, deletedAt: null },
        _sum: { total: true, paidAmount: true },
      });
      const owed = await this.outstandingByClient(ids);
      const back = await this.prisma.refund.groupBy({
        by: ['clientId'],
        where: { clientId: { in: ids }, deletedAt: null, status: 'COMPLETED', invoice: { type: 'SALE', deletedAt: null, status: { not: 'CANCELLED' } } },
        _sum: { totalAmount: true },
      });
      const refunded = new Map(back.map((r) => [r.clientId, Number(r._sum.totalAmount ?? 0)]));
      return new Map(
        grouped.map((g) => {
          // What was refunded is no longer billed, nor held as paid beyond the smaller bill.
          const billed = round2(Math.max(0, Number(g._sum.total ?? 0) - (refunded.get(g.clientId!) ?? 0)));
          const paid = Math.min(Number(g._sum.paidAmount ?? 0), billed);
          return [g.clientId, { billedTotal: billed, paidTotal: paid, outstandingBalance: (g.clientId && owed.get(g.clientId)) || 0 }] as const;
        }),
      );
    };
    const empty = { billedTotal: 0, paidTotal: 0, outstandingBalance: 0 };

    // "remaining" is computed, so it cannot be sorted in SQL — sort in memory.
    if (query.sortBy === 'remaining') {
      const all = await this.prisma.client.findMany({ relationLoadStrategy: 'join', where, include: { addresses: true } });
      const stats = await statsFor(all.map((c) => c.id));
      const enriched = all
        .map((c) => ({ ...c, ...(stats.get(c.id) ?? empty) }))
        .sort((a, b) => (sortDir === 'asc' ? a.outstandingBalance - b.outstandingBalance : b.outstandingBalance - a.outstandingBalance));
      return {
        items: enriched.slice((page - 1) * pageSize, page * pageSize),
        total: enriched.length,
        page,
        pageSize,
      };
    }

    const sortBy = ['name', 'createdAt', 'creditLimit', 'tier'].includes(query.sortBy ?? '') ? query.sortBy! : 'createdAt';
    const [items, total] = await Promise.all([
      this.prisma.client.findMany({ relationLoadStrategy: 'join',
        where,
        include: { addresses: true },
        orderBy: { [sortBy]: sortDir },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.client.count({ where }),
    ]);
    const stats = await statsFor(items.map((c) => c.id));
    return {
      items: items.map((c) => ({ ...c, ...(stats.get(c.id) ?? empty) })),
      total,
      page,
      pageSize,
    };
  }

  /** Lightweight profile for popups: basics + addresses + outstanding, no history lists. */
  async brief(id: string) {
    const [client, owed] = await Promise.all([
      this.prisma.client.findUnique({ relationLoadStrategy: 'join', where: { id }, include: { addresses: true } }),
      this.outstandingByClient([id]),
    ]);
    if (!client) throw new NotFoundException('Client not found');
    return {
      ...client,
      outstandingBalance: owed.get(id) ?? 0,
    };
  }

  /**
   * One client, with their history scoped to a date or a span of them.
   *
   * `from`/`to` move the *lists* only. Lifetime value and the outstanding
   * balance stay whole however the page is filtered: a balance that shrank
   * because someone picked last month would be read as money collected, and
   * "what does this customer owe" has exactly one right answer.
   */
  async findOne(id: string, query: { from?: string; to?: string } = {}) {
    const period = dateRange(query.from, query.to);
    /*
     * How many rows of each kind come back. Reported alongside the true
     * counts below, because a list quietly cut off at its window looks
     * exactly like a client who only ever had that many transactions.
     */
    const WINDOW = 200;
    const client = await this.prisma.client.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        addresses: true,
        storeCreditEntries: { orderBy: { createdAt: 'desc' }, take: 50 },
        invoices: {
          where: { type: 'SALE', deletedAt: null, ...dateWhere('issueDate', query.from, query.to) },
          orderBy: { issueDate: 'desc' },
          take: WINDOW,
        },
        quotations: {
          where: { deletedAt: null, ...dateWhere('createdAt', query.from, query.to) },
          orderBy: { createdAt: 'desc' },
          take: WINDOW,
        },
        // The purchase history proper. Ordered and filtered on `orderDate`,
        // which is the day of the sale — an order back-dated to when it
        // actually happened belongs in that day, not in the day it was typed.
        salesOrders: {
          where: { deletedAt: null, ...dateWhere('orderDate', query.from, query.to) },
          orderBy: { orderDate: 'desc' },
          take: WINDOW,
        },
        payments: {
          where: { deletedAt: null, ...dateWhere('paymentDate', query.from, query.to) },
          orderBy: { paymentDate: 'desc' },
          take: WINDOW,
        },
        warrantyClaims: {
          where: { deletedAt: null, ...dateWhere('openedAt', query.from, query.to) },
          orderBy: { openedAt: 'desc' },
          take: WINDOW,
        },
      },
    });
    if (!client) throw new NotFoundException('Client not found');
    const agg = await this.prisma.invoice.aggregate({
      where: { clientId: id, type: 'SALE', deletedAt: null, status: { not: 'CANCELLED' } },
      _sum: { total: true, paidAmount: true },
    });
    const owed = await this.outstandingByClient([id]);

    // Counted rather than inferred from the arrays above, which stop at the
    // window and so can only ever say "at least this many".
    const [poCount, invCount, payCount, quoCount, claimCount] = await this.prisma.$transaction([
      this.prisma.salesOrder.count({ where: { clientId: id, deletedAt: null, ...dateWhere('orderDate', query.from, query.to) } }),
      this.prisma.invoice.count({ where: { clientId: id, type: 'SALE', deletedAt: null, ...dateWhere('issueDate', query.from, query.to) } }),
      this.prisma.payment.count({ where: { clientId: id, deletedAt: null, ...dateWhere('paymentDate', query.from, query.to) } }),
      this.prisma.quotation.count({ where: { clientId: id, deletedAt: null, ...dateWhere('createdAt', query.from, query.to) } }),
      this.prisma.warrantyClaim.count({ where: { clientId: id, deletedAt: null, ...dateWhere('openedAt', query.from, query.to) } }),
    ]);

    // What the chosen window itself came to, beside the lifetime figures, so
    // "how much did they spend in March" has an answer on the page.
    // Added up in the database: the lists above stop at the window.
    const inPeriod = { clientId: id, type: 'SALE' as const, deletedAt: null, status: { not: 'CANCELLED' as const }, ...dateWhere('issueDate', query.from, query.to) };
    const billed = await this.prisma.invoice.aggregate({ where: inPeriod, _sum: { total: true }, _count: { _all: true } });
    const refundedOf = async (invoice: typeof inPeriod | { clientId: string; type: 'SALE'; deletedAt: null; status: { not: 'CANCELLED' } }) =>
      Number((await this.prisma.refund.aggregate({ where: { deletedAt: null, status: 'COMPLETED', invoice }, _sum: { totalAmount: true } }))._sum.totalAmount ?? 0);
    const moved = await this.prisma.payment.groupBy({
      by: ['direction'],
      where: { clientId: id, deletedAt: null, method: { not: 'STORE_CREDIT' }, ...dateWhere('paymentDate', query.from, query.to) },
      _sum: { amount: true },
    });
    return {
      ...client,
      lifetimeValue: round2(Math.max(0, Number(agg._sum.total ?? 0) - (await refundedOf({ clientId: id, type: 'SALE', deletedAt: null, status: { not: 'CANCELLED' } })))),
      outstandingBalance: owed.get(id) ?? 0,
      period: {
        from: period?.gte?.toISOString() ?? null,
        to: period?.lte?.toISOString() ?? null,
        billed: round2(Math.max(0, Number(billed._sum.total ?? 0) - (await refundedOf(inPeriod)))),
        // Money that came in or went back; spending store credit is neither.
        collected: round2(moved.reduce((s, m) => s + (m.direction === 'INCOMING' ? 1 : -1) * Number(m._sum.amount ?? 0), 0)),
        orderCount: poCount,
        invoiceCount: billed._count._all,
      },
      /** True counts behind each list, so the page can say what it is not showing. */
      totals: {
        salesOrders: poCount,
        invoices: invCount,
        payments: payCount,
        quotations: quoCount,
        warrantyClaims: claimCount,
      },
    };
  }

  async create(userId: string, data: ClientDto) {
    const { addresses, ...clientData } = data;
    const client = await this.prisma.client.create({
      data: {
        ...clientData,
        addresses: addresses?.length ? { create: addresses } : undefined,
      },
      include: { addresses: true },
    });
    await this.audit.log(userId, 'CREATE', 'Client', client.id, { name: client.name });
    return client;
  }

  async update(userId: string, id: string, data: UpdateClientDto) {
    const { addresses, ...clientData } = data;
    // Together: a failure part way must not leave the client with its addresses gone.
    await this.prisma.$transaction(async (tx) => {
      await tx.client.update({ where: { id }, data: clientData });
      if (addresses) {
        await tx.clientAddress.deleteMany({ where: { clientId: id } });
        if (addresses.length) await tx.clientAddress.createMany({ data: addresses.map((a: any) => ({ ...a, clientId: id })) });
      }
    });
    await this.audit.log(userId, 'UPDATE', 'Client', id);
    return this.prisma.client.findUnique({ relationLoadStrategy: 'join', where: { id }, include: { addresses: true } });
  }

  /**
   * Delete a client: permanently when they have no history at all, otherwise
   * archived so invoices and payments keep resolving.
   *
   * `addresses` is excluded — it is captured on the client form itself, so a
   * client entered by mistake usually has one, and it cascades with the client.
   * See `common/safe-delete.ts`.
   */
  private async clientUsage(id: string) {
    const [quotations, salesOrders, invoices, payments, refunds, warrantyClaims, serviceJobs, installations, creditMoves] =
      await this.prisma.$transaction([
        this.prisma.quotation.count({ where: { clientId: id } }),
        this.prisma.salesOrder.count({ where: { clientId: id } }),
        this.prisma.invoice.count({ where: { clientId: id } }),
        this.prisma.payment.count({ where: { clientId: id } }),
        this.prisma.refund.count({ where: { clientId: id } }),
        this.prisma.warrantyClaim.count({ where: { clientId: id } }),
        this.prisma.serviceJob.count({ where: { clientId: id } }),
        this.prisma.installation.count({ where: { clientId: id } }),
        this.prisma.storeCreditEntry.count({ where: { clientId: id } }),
      ]);
    return { quotations, salesOrders, invoices, payments, refunds, warrantyClaims, serviceJobs, installations, creditMoves };
  }

  /**
   * Bring an archived client back into active use. Archiving only sets
   * `deletedAt` and clears `isActive`, so restoring is the exact inverse:
   * nothing was destroyed, and every document that referenced it still does.
   */
  async restore(userId: string, id: string) {
    const row = await this.prisma.client.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Client not found');
    if (!row.deletedAt) return { success: true, alreadyActive: true };
    await this.prisma.client.update({ where: { id }, data: { deletedAt: null, isActive: true } });
    await this.audit.log(userId, 'RESTORE', 'Client', id);
    return { success: true, alreadyActive: false };
  }

  /** Money still open either way, which would drop out of sight with the client. */
  private async openWith(id: string): Promise<{ blockedReason?: 'HAS_DEBT' | 'HAS_CREDIT' }> {
    if (((await this.outstandingByClient([id])).get(id) ?? 0) > 0.005) return { blockedReason: 'HAS_DEBT' };
    const credit = await this.prisma.storeCreditEntry.aggregate({ where: { clientId: id }, _sum: { amount: true } });
    return Number(credit._sum.amount ?? 0) > 0.005 ? { blockedReason: 'HAS_CREDIT' } : {};
  }

  /** Can this be deleted outright? `remove()` re-checks server-side. */
  async usage(id: string): Promise<UsageReport> {
    const counts = await this.clientUsage(id);
    const used = !isUnused(counts);
    return { used, usedBy: usedBy(counts), archivable: used, ...(await this.openWith(id)) };
  }

  async remove(userId: string, id: string): Promise<SafeDeleteResult> {
    const client = await this.prisma.client.findUnique({ where: { id } });
    if (!client) throw new NotFoundException('Client not found');

    const counts = await this.clientUsage(id);

    const open = (await this.openWith(id)).blockedReason;
    if (open) {
      throw new BadRequestException(
        open === 'HAS_DEBT'
          ? `"${client.name}" still owes money, so they cannot be archived`
          : `"${client.name}" still has store credit, so they cannot be archived`,
      );
    }
    if (!isUnused(counts)) {
      await this.prisma.client.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
      await this.audit.log(userId, 'ARCHIVE', 'Client', id);
      return { success: true, mode: 'ARCHIVED', usedBy: usedBy(counts) };
    }

    await this.prisma.client.delete({ where: { id } });
    await this.audit.log(userId, 'PURGE', 'Client', id);
    return { success: true, mode: 'PURGED', usedBy: {} };
  }
}
