import { paidShare } from '../common/paid-share';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { StockService } from '../inventory/stock.service';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';
import { round2 } from '../common/calc';
import { refundSplit } from '../common/refund-cash';
import { moveStoreCredit } from '../common/store-credit';
import { bundleLines, bundleParts, withPieceQuantities } from '../common/composite-items';
import type { RefundDto, RefundFromOrderDto } from './refunds.controller';

/** What a request asks to return, to tell a repeat from a different request. */
const asked = (items: { productId?: string | null; description?: string | null; quantity: number }[]) => {
  const byItem = new Map<string, number>();
  for (const i of items) {
    const key = i.productId ?? `custom:${i.description}`;
    byItem.set(key, (byItem.get(key) ?? 0) + i.quantity);
  }
  return JSON.stringify([...byItem].sort());
};

/** Roles that may say yes or no to a refund, or take one off the books. */
export const canDecideRefunds = (role: string) => role === 'ADMIN' || role === 'MANAGER';

/**
 * The units among these serials that are out with a customer on this sale.
 * A refund may only touch those: a serial that belongs to another sale, or is
 * back in stock, is not this customer's to return.
 */
const soldOnSale = (
  invoiceId: string,
  salesOrderId: string | null | undefined,
  productId: string | Prisma.StringFilter<'ProductUnit'>,
  serials: string[],
): Prisma.ProductUnitWhereInput => ({
  serialNumber: { in: serials },
  productId,
  status: 'SOLD',
  OR: [{ invoiceId }, ...(salesOrderId ? [{ salesOrderId }] : [])],
});

const NOT_SOLD_HERE = 'A serial number on this refund was not sold on this sale';
const DELETED = 'This refund has been deleted';
const CANNOT_DELETE_COMPLETED =
  'A completed refund cannot be deleted: its goods and money have already gone back';

/**
 * The invoice lines a refund line gives back. Parts of a bundle come back only
 * with their bundle, which is what was charged for.
 */
type InvoicedLine = Parameters<typeof withPieceQuantities>[0][number] & { productId: string | null; description: string | null };

const invoicedLines = <T extends InvoicedLine>(
  items: T[],
  productId: string | null | undefined,
  description: string | null | undefined,
) =>
  withPieceQuantities(items).filter(
    (i) => !i.parentItemId && (productId ? i.productId === productId : !i.productId && i.description === description),
  );

/**
 * The refunds that use up what was invoiced. A completed one always does, its
 * goods did come back. A waiting one only until it is rejected or deleted.
 */
const counted = (invoiceId: string): Prisma.RefundWhereInput => ({
  invoiceId,
  status: { not: 'REJECTED' },
  OR: [{ deletedAt: null }, { status: 'COMPLETED' }],
});

@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    private stock: StockService,
    private salesOrders: SalesOrdersService,
  ) {}

  /**
   * Create a refund starting from a sales order (the UI works in orders, not
   * invoices). Resolves the order's active invoice — generating the full
   * invoice first when none exists — then delegates to the regular flow.
   * For an admin or manager the refund is approved and completed at once, so
   * resellable items are restocked into the order's warehouse without extra
   * steps. Anyone else only raises it: it waits as PENDING, and nothing moves
   * until it is approved.
   */
  async createFromOrder(userId: string, role: string, dto: RefundFromOrderDto) {
    const so = await this.prisma.salesOrder.findUnique({ relationLoadStrategy: 'join',
      where: { id: dto.salesOrderId },
      include: {
        invoices: {
          where: { deletedAt: null, status: { not: 'CANCELLED' } },
          include: { items: { select: { productId: true, description: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status === 'CANCELLED') throw new BadRequestException('Cannot refund a cancelled order');
    if (so.status === 'PENDING') throw new BadRequestException('Order is not confirmed yet — cancel it instead of refunding');

    // An order can carry a deposit invoice beside the one that lists the goods.
    const holding = so.invoices.find((inv) =>
      dto.items.every((i) => inv.items?.some((l) => (i.productId ? l.productId === i.productId : l.description === i.description))),
    );
    const invoiceId = holding?.id ?? so.invoices[0]?.id ?? (await this.salesOrders.ensureInvoice(userId, so.id));
    const refund = await this.create(userId, { ...dto, invoiceId });
    // A repeated request carries on from wherever the first one stopped.
    if (!canDecideRefunds(role) || !['PENDING', 'APPROVED'].includes(refund.status)) return refund;
    if (refund.status === 'PENDING') await this.approve(userId, refund.id);
    return this.complete(userId, refund.id, so.warehouseId);
  }

  findAll(query: { status?: string; clientId?: string; salesOrderId?: string; search?: string; page?: number; pageSize?: number }) {
    const where: Prisma.RefundWhereInput = { deletedAt: null };
    if (query.status) where.status = query.status as any;
    if (query.clientId) where.clientId = query.clientId;
    if (query.salesOrderId) where.invoice = { salesOrderId: query.salesOrderId };
    if (query.search) {
      where.OR = [
        { number: { contains: query.search, mode: 'insensitive' } },
        { client: { name: { contains: query.search, mode: 'insensitive' } } },
        { invoice: { number: { contains: query.search, mode: 'insensitive' } } },
      ];
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const totalPromise = this.prisma.refund.count({ where });
    return this.prisma.refund
      .findMany({ relationLoadStrategy: 'join',
        where,
        include: {
          client: { select: { name: true } },
          invoice: { select: { id: true, number: true, salesOrderId: true, salesOrder: { select: { id: true, number: true } } } },
          items: { include: { product: { select: { sku: true, name: true } } } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      })
      .then(async (items) => ({ items, total: await totalPromise, page, pageSize }));
  }

  async findOne(id: string) {
    const r = await this.prisma.refund.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        client: true,
        invoice: { include: { items: true } },
        items: { include: { product: { select: { sku: true, name: true } } } },
        createdBy: { select: { name: true } },
        approvedBy: { select: { name: true } },
      },
    });
    if (!r) throw new NotFoundException('Refund not found');
    return r;
  }

  async create(userId: string, dto: RefundDto) {
    const { refund, created } = await this.prisma.$transaction((tx) => this.createIn(tx, userId, dto), { timeout: 20_000 });
    if (created) {
      await this.audit.log(userId, 'CREATE', 'Refund', refund.id, { number: refund.number, totalAmount: Number(refund.totalAmount) });
    }
    return refund;
  }

  /** Check and save together: another refund on this sale waits until this one is saved. */
  private async createIn(tx: Prisma.TransactionClient, userId: string, dto: RefundDto) {
    await tx.invoice.updateMany({ where: { id: dto.invoiceId }, data: { paidAmount: { increment: 0 } } });
    if (dto.requestId) {
      const existing = await tx.refund.findUnique({ where: { id: dto.requestId }, include: { items: true } });
      if (existing) {
        if (existing.invoiceId !== dto.invoiceId || asked(existing.items) !== asked(dto.items)) {
          throw new ConflictException('A different refund was already recorded by this request. Check the refunds list.');
        }
        return { refund: existing, created: false };
      }
    }

    const invoice = await tx.invoice.findUnique({ relationLoadStrategy: 'join',
      where: { id: dto.invoiceId },
      include: {
        items: { include: { product: { select: { isService: true, costPrice: true } } } },
        salesOrder: { select: { items: { where: { productId: null, isComposite: false, parentItemId: null } } } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.type !== 'SALE') throw new BadRequestException('Refunds apply to sale invoices');
    if (invoice.deletedAt || invoice.status === 'CANCELLED')
      throw new BadRequestException('This invoice is cancelled, so it cannot be refunded');
    if (!invoice.clientId) throw new BadRequestException('Invoice has no client');

    // Validate quantities against what was invoiced (minus already returned)
    const inThisRefund = new Map<string, number>();
    const namedSerials = new Set<string>();
    // What is refunded for each item: never more than was paid for it.
    const money = new Map<string, { match: Prisma.ReturnItemWhereInput; paid: number; quantity: number; asked: number }>();
    const share = paidShare(invoice);
    // What one bundle on each bundle line of this refund costs.
    const bundleCosts = new Map<any, number>();
    for (const item of dto.items) {
      if (!item.productId && !item.description) throw new BadRequestException('Each refund line needs a product or a name');
      const match = item.productId
        ? { productId: item.productId }
        : { productId: null, description: item.description };
      const label = item.productId ? `product #${item.productId}` : `"${item.description}"`;
      const lines = invoicedLines(invoice.items, item.productId, item.description);
      const isBundle = !item.productId && lines.some((i) => i.isComposite);
      const invoicedQty = lines.reduce((s, i) => s + i.quantity, 0);
      const previouslyReturned = await tx.returnItem.aggregate({
        where: {
          ...match,
          refund: counted(dto.invoiceId),
        },
        _sum: { quantity: true },
      });
      const alreadyReturned = previouslyReturned._sum.quantity ?? 0;
      // The same item may be on several lines, so they are counted together.
      const key = item.productId ?? `custom:${item.description}`;
      const requested = (inThisRefund.get(key) ?? 0) + item.quantity;
      inThisRefund.set(key, requested);
      if (requested + alreadyReturned > invoicedQty) {
        throw new BadRequestException(
          `Return quantity for ${label} exceeds invoiced quantity (${invoicedQty}, already returned ${alreadyReturned})`,
        );
      }
      const invoicedPrice = Math.max(0, ...lines.map((i) => round2((Number(i.lineTotal) / Number(i.quantity)) * share)));
      if (round2(item.unitPrice) > invoicedPrice) {
        throw new BadRequestException(`Refund price for ${label} exceeds the invoiced price (${invoicedPrice})`);
      }
      const sum = money.get(key) ?? {
        match,
        paid: round2(lines.reduce((s, i) => s + Number(i.lineTotal), 0) * share),
        quantity: invoicedQty - alreadyReturned,
        asked: 0,
      };
      sum.asked += item.quantity * item.unitPrice;
      money.set(key, sum);

      const parts = isBundle
        ? bundleParts(invoice.items, item.description!, requested - item.quantity + alreadyReturned, item.quantity)
        : null;
      if (parts) {
        const cost = [...parts.values()].reduce((s, p) => s + p.costPrice * p.quantity, 0);
        bundleCosts.set(item, round2(cost / item.quantity));
      }

      const serials: string[] = item.serialNumbers ?? [];
      if (serials.length) {
        if (!parts && serials.length > item.quantity) {
          throw new BadRequestException(`More serial numbers than the quantity returned for ${label}`);
        }
        for (const serial of serials) {
          if (namedSerials.has(serial)) throw new BadRequestException(`Serial number ${serial} is listed twice`);
          namedSerials.add(serial);
        }
        if (parts) {
          const units = await tx.productUnit.findMany({
            where: soldOnSale(invoice.id, invoice.salesOrderId, { in: [...parts.keys()] }, serials),
            select: { productId: true },
          });
          if (units.length !== serials.length) throw new BadRequestException(NOT_SOLD_HERE);
          for (const [productId, part] of parts) {
            if (units.filter((u) => u.productId === productId).length > part.quantity) {
              throw new BadRequestException(`More serial numbers than the quantity returned for ${label}`);
            }
          }
          continue;
        }
        if (!item.productId) throw new BadRequestException(NOT_SOLD_HERE);
        const sold = await tx.productUnit.count({
          where: soldOnSale(invoice.id, invoice.salesOrderId, item.productId, serials),
        });
        if (sold !== serials.length) throw new BadRequestException(NOT_SOLD_HERE);
      }
    }

    let totalAmount = 0;
    for (const [key, sum] of money) {
      const before = await tx.returnItem.findMany({
        where: { ...sum.match, refund: counted(dto.invoiceId) },
        select: { quantity: true, unitPrice: true },
      });
      const left = Math.max(0, round2(sum.paid - before.reduce((s, i) => s + i.quantity * Number(i.unitPrice), 0)));
      // The return that completes an item takes what rounding left over.
      const last = inThisRefund.get(key) === sum.quantity && left - sum.asked <= 0.01 * (sum.quantity + 1);
      totalAmount = round2(totalAmount + (last ? left : Math.min(left, round2(sum.asked))));
    }
    const split = dto.method === 'SPLIT' ? round2(dto.creditAmount ?? 0) : 0;
    if (dto.method === 'SPLIT' && !(split > 0 && split < totalAmount)) {
      throw new BadRequestException(`Choose how much of the ${totalAmount.toFixed(2)} goes to store credit`);
    }
    const number = await this.numbering.next('REFUND', tx);
    const refund = await tx.refund.create({
      data: {
        id: dto.requestId,
        number,
        invoiceId: dto.invoiceId,
        clientId: invoice.clientId,
        reason: dto.reason ?? 'OTHER',
        method: dto.method ?? 'CASH',
        totalAmount,
        // The split asked for; completing replaces it with what was given.
        creditAmount: split,
        notes: dto.notes,
        createdById: userId,
        items: {
          create: dto.items.map((i) => ({
            productId: i.productId ?? null,
            description: i.productId ? null : i.description,
            costPrice: i.productId
              ? null
              : (bundleCosts.get(i) ??
                invoice.salesOrder?.items.find((l) => l.description === i.description)?.costPrice ??
                null),
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            condition: i.condition ?? 'RESELLABLE',
            serialNumbers: i.serialNumbers ?? undefined,
          })),
        },
      },
      include: { items: true },
    });
    return { refund, created: true };
  }

  /** The invoice and what has moved on it, as `refundSplit` wants them. */
  private sale(db: Prisma.TransactionClient, invoiceId: string, except?: string) {
    return db.invoice.findUnique({ relationLoadStrategy: 'join',
      where: { id: invoiceId },
      select: {
        total: true,
        exchangeRate: true,
        salesOrderId: true,
        refunds: {
          where: { deletedAt: null, status: 'COMPLETED', ...(except && { id: { not: except } }) },
          select: { id: true, method: true, totalAmount: true, createdAt: true, completedAt: true, cashAmount: true, creditAmount: true },
        },
        payments: { where: { deletedAt: null }, select: { direction: true, amount: true, exchangeRate: true, createdAt: true } },
      },
    });
  }

  /** Before refunding `amount`: how much clears debt and how much goes back to the client. */
  async preview(query: { salesOrderId?: string; invoiceId?: string; amount?: number }) {
    const invoiceId =
      query.invoiceId ??
      (
        await this.prisma.invoice.findFirst({
          where: { salesOrderId: query.salesOrderId ?? '', deletedAt: null, status: { not: 'CANCELLED' } },
          select: { id: true },
        })
      )?.id;
    const invoice = invoiceId ? await this.sale(this.prisma, invoiceId) : null;
    // No invoice yet means nothing was paid.
    if (!invoice) return { owed: null, handBack: 0 };
    return refundSplit(invoice, invoice.refunds, invoice.payments, Math.max(0, Number(query.amount) || 0));
  }

  /**
   * Record what completing this refund gives back. It first clears what is still
   * owed on the sale; only the rest goes to the client, as cash, credit or both.
   */
  private async giveBack(
    tx: Prisma.TransactionClient,
    userId: string,
    r: { id: string; invoiceId: string; clientId: string; method: string; totalAmount: unknown; creditAmount: unknown },
  ) {
    // A payment or another refund on this sale waits until this one is done.
    await tx.invoice.updateMany({ where: { id: r.invoiceId }, data: { paidAmount: { increment: 0 } } });
    const invoice = (await this.sale(tx, r.invoiceId, r.id))!;
    const { handBack } = refundSplit(invoice, invoice.refunds, invoice.payments, Number(r.totalAmount));
    const credit =
      r.method === 'STORE_CREDIT' ? handBack : r.method === 'SPLIT' ? Math.min(handBack, Number(r.creditAmount)) : 0;
    const cash = r.method === 'CASH' || r.method === 'SPLIT' ? round2(handBack - credit) : 0;

    await tx.refund.update({ where: { id: r.id }, data: { completedAt: new Date(), cashAmount: cash, creditAmount: credit } });
    await moveStoreCredit(tx, {
      clientId: r.clientId,
      amount: credit,
      source: 'REFUND',
      refundId: r.id,
      salesOrderId: invoice.salesOrderId,
      userId,
    });
  }

  /** Approve or reject once: whichever request arrives second is refused. */
  private async decide(id: string, data: Prisma.RefundUncheckedUpdateManyInput) {
    const claimed = await this.prisma.refund.updateMany({ where: { id, status: 'PENDING', deletedAt: null }, data });
    if (!claimed.count) throw new BadRequestException('Refund has already been approved, rejected or deleted');
    return this.prisma.refund.findUnique({ where: { id } });
  }

  async approve(userId: string, id: string) {
    const r = await this.prisma.refund.findUnique({ where: { id } });
    if (!r) throw new NotFoundException('Refund not found');
    if (r.deletedAt) throw new BadRequestException(DELETED);
    if (r.status !== 'PENDING') throw new BadRequestException(`Refund is ${r.status}`);
    const updated = await this.decide(id, { status: 'APPROVED', approvedById: userId });
    await this.audit.log(userId, 'APPROVE', 'Refund', id, { number: r.number });
    return updated;
  }

  async reject(userId: string, id: string, reason?: string) {
    const r = await this.prisma.refund.findUnique({ where: { id } });
    if (!r) throw new NotFoundException('Refund not found');
    if (r.deletedAt) throw new BadRequestException(DELETED);
    if (r.status !== 'PENDING') throw new BadRequestException(`Refund is ${r.status}`);
    const updated = await this.decide(id, {
      status: 'REJECTED',
      approvedById: userId,
      notes: reason ? `${r.notes ?? ''}\nRejected: ${reason}`.trim() : r.notes,
    });
    await this.audit.log(userId, 'REJECT', 'Refund', id, { number: r.number, reason });
    return updated;
  }

  /**
   * Complete an approved refund: restock resellable items (or mark damaged),
   * flag serial units RETURNED/DAMAGED, and issue store credit if applicable.
   */
  async complete(userId: string, id: string, warehouseId: string) {
    const r = await this.prisma.refund.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        invoice: {
          select: { salesOrderId: true, items: { include: { product: { select: { isService: true } } } } },
        },
        items: { include: { product: { select: { isService: true } } } },
      },
    });
    if (!r) throw new NotFoundException('Refund not found');
    if (r.deletedAt) throw new BadRequestException(DELETED);
    if (r.status !== 'APPROVED') throw new BadRequestException('Refund must be approved first');

    await this.prisma.$transaction(async (tx) => {
      // Claim first, so a second request cannot restock or credit again.
      const claimed = await tx.refund.updateMany({
        where: { id, status: 'APPROVED', deletedAt: null },
        data: { status: 'COMPLETED' },
      });
      if (!claimed.count) throw new BadRequestException('Refund is already completed or deleted');
      // Cancelling an order puts back whatever its refunds have not, so goods
      // cannot also come back afterwards. Writing to the order waits for a
      // cancel that is under way, then sees it.
      if (r.invoice?.salesOrderId) {
        const open = await tx.salesOrder.updateMany({
          where: { id: r.invoice.salesOrderId, status: { not: 'CANCELLED' } },
          data: { total: { increment: 0 } },
        });
        if (!open.count) throw new BadRequestException('The order behind this refund is cancelled');
      }
      const invoiceItems = r.invoice?.items ?? [];
      const bundlesHere = new Map<string, number>();
      for (const item of r.items) {
        if (item.product?.isService) continue; // services are never restocked
        // What goes back: the product itself, or the products inside a bundle.
        // A custom item has neither, so there is no stock to put it back into.
        let returning: [string, number][] = item.productId ? [[item.productId, item.quantity]] : [];
        if (!item.productId && item.description && bundleLines(invoiceItems, item.description).length) {
          const earlier = await tx.returnItem.aggregate({
            where: {
              productId: null,
              description: item.description,
              refund: { invoiceId: r.invoiceId, status: 'COMPLETED', id: { not: r.id } },
            },
            _sum: { quantity: true },
          });
          const before = bundlesHere.get(item.description) ?? 0;
          bundlesHere.set(item.description, before + item.quantity);
          const skip = (earlier._sum.quantity ?? 0) + before;
          returning = [...bundleParts(invoiceItems, item.description, skip, item.quantity)]
            .filter(([, part]) => !part.isService)
            .map(([productId, part]): [string, number] => [productId, part.quantity]);
        }
        if (item.condition === 'RESELLABLE') {
          for (const [productId, quantity] of returning) {
            await this.stock.adjustStock(tx, {
              productId,
              warehouseId,
              delta: quantity,
              type: 'RETURN_IN',
              userId,
              reason: `Refund ${r.number} — restocked`,
              refType: 'Refund',
              refId: r.id,
            });
          }
        }
        const serials = (item.serialNumbers as string[] | null) ?? [];
        if (serials.length) {
          if (!returning.length) throw new BadRequestException(NOT_SOLD_HERE);
          // Resellable units go straight back into stock, fully detached from
          // the old sale, so their serial numbers are sellable again.
          // Checked again here: the unit may have moved since the refund was raised.
          const productIds = { in: returning.map(([productId]) => productId) };
          const returned = await tx.productUnit.updateMany({
            where: soldOnSale(r.invoiceId, r.invoice?.salesOrderId, productIds, serials),
            data:
              item.condition === 'RESELLABLE'
                ? {
                    status: 'IN_STOCK',
                    warehouseId,
                    salesOrderId: null,
                    invoiceId: null,
                    warrantyStartDate: null,
                    warrantyEndDate: null,
                    performanceWarrantyEndDate: null,
                  }
                : { status: 'DAMAGED', warehouseId },
          });
          if (returned.count !== serials.length) throw new BadRequestException(NOT_SOLD_HERE);
        }
      }
      await this.giveBack(tx, userId, r);
    });
    await this.audit.log(userId, 'COMPLETE', 'Refund', id, { number: r.number, method: r.method });
    await this.closeOutOrder(userId, r.invoiceId, r.number);
    return this.findOne(id);
  }

  /**
   * Cancel the sales order behind this refund once nothing is left of the sale.
   *
   * Run after the refund's own transaction commits, and deliberately kept off
   * its failure path: the goods have already gone back on the shelf and cannot
   * be un-restocked from here, so an order that refuses to cancel must not take
   * a completed refund down with it. Such an order simply stays open and can be
   * cancelled by hand — which a full refund has already made permissible.
   */
  private async closeOutOrder(userId: string, invoiceId: string, number: string) {
    try {
      const invoice = await this.prisma.invoice.findUnique({
        where: { id: invoiceId },
        select: { salesOrderId: true },
      });
      if (!invoice?.salesOrderId) return;
      await this.salesOrders.cancelIfFullyRefunded(userId, invoice.salesOrderId);
    } catch (err) {
      this.logger.error(
        `Refund ${number} completed but its order could not be closed out — cancel it by hand: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /**
   * Deleting only takes a refund off the list; it undoes nothing. So one that
   * has moved goods or money stays. The status is part of the write, so a
   * refund being completed at the same moment cannot slip through.
   */
  async remove(userId: string, id: string) {
    const refund = await this.prisma.refund.findUnique({ where: { id } });
    if (!refund) throw new NotFoundException('Refund not found');
    const deleted = await this.prisma.refund.updateMany({
      where: { id, status: { not: 'COMPLETED' } },
      data: { deletedAt: new Date() },
    });
    if (!deleted.count) throw new BadRequestException(CANNOT_DELETE_COMPLETED);
    await this.audit.log(userId, 'DELETE', 'Refund', id, { number: refund.number });
    return { success: true };
  }

  async restore(userId: string, id: string) {
    const refund = await this.prisma.refund.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: { items: true, invoice: { include: { items: true } } },
    });
    if (!refund) throw new NotFoundException('Refund not found');
    if (refund.deletedAt && (refund.status === 'PENDING' || refund.status === 'APPROVED')) {
      await this.assertStillRefundable(refund);
    }
    await this.prisma.refund.update({
      where: { id },
      data: { deletedAt: null },
    });
    await this.audit.log(userId, 'RESTORE', 'Refund', id, { number: refund.number });
    return { success: true };
  }

  /** While a refund was deleted, its items could be refunded again or its invoice replaced. */
  private async assertStillRefundable(
    refund: Prisma.RefundGetPayload<{ include: { items: true; invoice: { include: { items: true } } } }>,
  ) {
    const { invoice } = refund;
    if (invoice.deletedAt || invoice.status === 'CANCELLED') {
      throw new BadRequestException('The invoice behind this refund was cancelled or replaced');
    }
    const wanted = new Map<string, { productId: string | null; description: string | null; quantity: number }>();
    for (const { productId, description, quantity } of refund.items) {
      const key = productId ?? `custom:${description}`;
      wanted.set(key, { productId, description, quantity: (wanted.get(key)?.quantity ?? 0) + quantity });
    }
    for (const { productId, description, quantity } of wanted.values()) {
      const returned = await this.prisma.returnItem.aggregate({
        where: {
          ...(productId ? { productId } : { productId: null, description }),
          refund: counted(refund.invoiceId),
        },
        _sum: { quantity: true },
      });
      const invoiced = invoicedLines(invoice.items, productId, description).reduce((s, i) => s + i.quantity, 0);
      if (quantity + (returned._sum.quantity ?? 0) > invoiced) {
        throw new BadRequestException('Items on this refund have been refunded since it was deleted');
      }
    }
  }
}
