import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, DiscountType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { calcDocTotals, calcLine, round2 } from '../common/calc';
import { buildCompositeItems, writeSubItems } from '../common/composite-items';
import type { InvoiceDto } from './invoices.controller';

/** The warranty dates a unit gets when sold on `issueDate`. */
function warrantyFrom(issueDate: Date, product: { warrantyMonths: number | null; performanceWarrantyMonths: number | null }) {
  const start = new Date(issueDate);
  const addMonths = (m: number | null) => {
    if (!m) return null;
    const d = new Date(start);
    d.setMonth(d.getMonth() + m);
    return d;
  };
  return {
    warrantyStartDate: start,
    warrantyEndDate: addMonths(product.warrantyMonths),
    performanceWarrantyEndDate: addMonths(product.performanceWarrantyMonths),
  };
}

/**
 * An invoice as the services write it: the request, plus what only the server
 * sets when it turns a sales order into one.
 */
export type InvoiceInput = Omit<InvoiceDto, 'discountType' | 'items'> & {
  discountType?: DiscountType | null;
  showSubItemsOnInvoice?: boolean;
  items: (InvoiceDto['items'][number] & { _sourceItemId?: string })[];
};

@Injectable()
export class InvoicesService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
  ) {}

  findAll(query: {
    search?: string;
    status?: string;
    type?: string;
    clientId?: string;
    supplierId?: string;
    page?: number;
    pageSize?: number;
  }) {
    const where: Prisma.InvoiceWhereInput = { deletedAt: null };
    if (query.status) where.status = query.status as any;
    if (query.type) where.type = query.type as any;
    if (query.clientId) where.clientId = query.clientId;
    if (query.supplierId) where.supplierId = query.supplierId;
    if (query.search) {
      where.OR = [
        { number: { contains: query.search, mode: 'insensitive' } },
        { client: { name: { contains: query.search, mode: 'insensitive' } } },
        { supplier: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const totalPromise = this.prisma.invoice.count({ where });
    return this.prisma.invoice
      .findMany({ relationLoadStrategy: 'join',
        where,
        include: {
          client: { select: { name: true } },
          supplier: { select: { name: true } },
          salesOrder: { select: { number: true } },
        },
        orderBy: { issueDate: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      })
      .then(async (items) => ({ items, total: await totalPromise, page, pageSize }));
  }

  async findOne(id: string) {
    const inv = await this.prisma.invoice.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        client: { include: { addresses: true } },
        supplier: true,
        salesOrder: { select: { id: true, number: true } },
        purchaseOrder: { select: { id: true, number: true } },
        items: {
          where: { parentItemId: null },
          include: {
            product: { select: { sku: true, name: true } },
            subItems: { include: { product: { select: { sku: true, name: true } } } },
          },
        },
        payments: { where: { deletedAt: null }, orderBy: { paymentDate: 'desc' }, include: { createdBy: { select: { name: true } } } },
        schedules: { orderBy: { installmentNo: 'asc' } },
        units: { select: { id: true, serialNumber: true, productId: true, warrantyEndDate: true } },
        refunds: { select: { id: true, number: true, status: true, totalAmount: true } },
        createdBy: { select: { name: true } },
      },
    });
    if (!inv) throw new NotFoundException('Invoice not found');
    return inv;
  }

  /**
   * Create an invoice. For SALE invoices items carry a price snapshot; optional serialNumbers
   * per item link units and start their warranty clock.
   */
  async create(userId: string, dto: InvoiceDto) {
    await this.assertNoStockGoods(dto);
    const invoice = await this.prisma.$transaction((tx) => this.createIn(tx, userId, dto));
    await this.logCreated(userId, invoice);
    return this.findOne(invoice.id);
  }

  /** Goods leave stock through a sales order; an invoice typed by hand would bill them and move nothing. */
  private async assertNoStockGoods(dto: InvoiceDto) {
    if ((dto.type ?? 'SALE') !== 'SALE' || dto.salesOrderId) return;
    const lines = dto.items.flatMap((i: any) => [i, ...(i.subItems ?? [])]);
    const ids = lines.map((i: any) => i.productId).filter(Boolean) as string[];
    if (!ids.length) return;
    if (await this.prisma.product.count({ where: { id: { in: ids }, isService: false } })) {
      throw new BadRequestException('A product that is kept in stock is sold with a sales order, not a manual invoice');
    }
  }

  /** The audit entry for an invoice; written once its transaction has committed. */
  logCreated(userId: string, invoice: { id: string; number: string; total: any }) {
    return this.audit.log(userId, 'CREATE', 'Invoice', invoice.id, { number: invoice.number, total: Number(invoice.total) });
  }

  /**
   * Write an invoice as part of the caller's transaction.
   *
   * Everything here goes through `tx`: the hosted database allows one
   * connection per instance, so a query made beside the transaction would wait
   * for the transaction to end while the transaction waits for it.
   */
  async createIn(tx: Prisma.TransactionClient, userId: string, dto: InvoiceInput) {
    const isSale = (dto.type ?? 'SALE') === 'SALE';
    if (isSale && !dto.clientId) throw new BadRequestException('Sale invoices require a client');
    if (!isSale && !dto.supplierId) throw new BadRequestException('Purchase invoices require a supplier');

    // A purchase invoice prices its lines at cost, a sale invoice at sale price.
    const lines = await buildCompositeItems(tx, dto.items, isSale ? 'salePrice' : 'costPrice');
    const built = lines.map((line, idx) => ({
      ...line,
      // InvoiceItem has no autoPrice column — the bundle price is already resolved.
      autoPrice: undefined,
      description: line.description ?? '',
      _serialNumbers: dto.items[idx].serialNumbers as string[] | undefined,
      _sourceItemId: dto.items[idx]._sourceItemId as string | undefined,
    }));
    const totals = calcDocTotals(
      built.map((b: any) => b._totals),
      dto.discountType,
      dto.discountValue,
      dto.shippingFee ?? 0,
    );

    const number = await this.numbering.next('INVOICE', tx);
    const issueDate = dto.issueDate ? new Date(dto.issueDate) : new Date();

    const inv = await tx.invoice.create({
      data: {
        number,
        type: dto.type ?? 'SALE',
        clientId: dto.clientId,
        supplierId: dto.supplierId,
        salesOrderId: dto.salesOrderId,
        purchaseOrderId: dto.purchaseOrderId,
        issueDate,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : undefined,
        currency: dto.currency ?? 'USD',
        exchangeRate: dto.exchangeRate ?? 1,
        discountType: dto.discountType ?? null,
        discountValue: dto.discountValue ?? 0,
        shippingFee: dto.shippingFee ?? 0,
        notes: dto.notes,
        showSubItemsOnInvoice: dto.showSubItemsOnInvoice ?? false,
        ...totals,
        createdById: userId,
        items: {
          create: built.map(
            ({ _totals, _subItems, _serialNumbers, _sourceItemId, autoPrice, ...item }: any) => item,
          ),
        },
      },
    });

    await writeSubItems(tx.invoiceItem, 'invoiceId', inv.id, built as any);

    // Link serial-numbered units and start warranty
    for (const b of built) {
      if (!b._serialNumbers?.length || !b.productId) continue;
      const product = await tx.product.findUnique({ where: { id: b.productId } });
      const units = await tx.productUnit.findMany({
        where: { serialNumber: { in: b._serialNumbers }, productId: b.productId },
      });
      if (units.length !== b._serialNumbers.length)
        throw new BadRequestException(`Unknown serial numbers for product #${b.productId}`);
      // A unit already sold belongs to the sale it went out on.
      if (units.some((u) => u.status !== 'IN_STOCK'))
        throw new BadRequestException(`Some serial numbers for product #${b.productId} are not in stock`);
      const warrantyEnd = product?.warrantyMonths
        ? new Date(new Date(issueDate).setMonth(issueDate.getMonth() + product.warrantyMonths))
        : null;
      const perfEnd = product?.performanceWarrantyMonths
        ? new Date(new Date(issueDate).setMonth(issueDate.getMonth() + product.performanceWarrantyMonths))
        : null;
      await tx.productUnit.updateMany({
        where: { id: { in: units.map((u) => u.id) } },
        data: {
          invoiceId: inv.id,
          status: 'SOLD',
          warrantyStartDate: issueDate,
          warrantyEndDate: warrantyEnd,
          performanceWarrantyEndDate: perfEnd,
        },
      });
    }
    return inv;
  }

  /**
   * Copy a sales order's bundle sub-items onto the freshly created invoice.
   *
   * They are attached after the fact rather than inside `create`, because they
   * must hang off the invoice line that was generated for their parent, whose
   * id only exists once the invoice is written. They carry a zero line total:
   * the money is already in the bundle header, and counting it again would
   * double the invoice.
   */
  private async copyBundleSubItems(tx: Prisma.TransactionClient, orderItems: any[], invoiceId: string) {
    const parents = orderItems.filter((i) => i.isComposite && !i.parentItemId);
    if (!parents.length) return;

    const invoiceLines = await tx.invoiceItem.findMany({
      where: { invoiceId, isComposite: true },
      select: { id: true, description: true, quantity: true, unitPrice: true },
    });
    // Two bundles can share a name, so each invoice line takes one set of parts.
    const taken = new Set<string>();

    for (const parent of parents) {
      const children = orderItems.filter((c) => c.parentItemId === parent.id);
      if (!children.length) continue;
      const parentLabel = parent.description ?? parent.product?.name ?? 'Item';
      const sameName = invoiceLines.filter((l) => l.description === parentLabel && !taken.has(l.id));
      const invoiceParent =
        sameName.find(
          (l) => Number(l.quantity) === Number(parent.quantity) && Number(l.unitPrice) === Number(parent.unitPrice),
        ) ?? sameName[0];
      if (!invoiceParent) continue;
      taken.add(invoiceParent.id);

      await tx.invoiceItem.createMany({
        data: children.map((c) => ({
          invoiceId,
          parentItemId: invoiceParent.id,
          productId: c.productId ?? null,
          description: c.description ?? c.product?.name ?? 'Component',
          quantity: c.quantity,
          unit: c.unit ?? null,
          unitPrice: c.unitPrice,
          lineTotal: 0,
        })),
      });
    }
  }

  /** Generate a sale invoice directly from a sales order (full or percentage deposit). */
  async fromSalesOrder(userId: string, salesOrderId: string, opts: { percent?: number; dueDate?: string }) {
    const inv = await this.prisma.$transaction((tx) => this.fromSalesOrderIn(tx, userId, salesOrderId, opts));
    await this.logCreated(userId, inv);
    return this.findOne(inv.id);
  }

  /**
   * Hold the order until the transaction ends, by writing nothing to it, so two
   * requests cannot bill or pay it at the same time.
   */
  async lockOrder(tx: Prisma.TransactionClient, salesOrderId: string) {
    const locked = await tx.salesOrder.updateMany({ where: { id: salesOrderId }, data: { total: { increment: 0 } } });
    if (!locked.count) throw new NotFoundException('Sales order not found');
  }

  /**
   * The order's oldest active invoice, raising the full one if it has none.
   * Either way the order's sold serial numbers end up on it.
   */
  async ensureForOrderIn(tx: Prisma.TransactionClient, userId: string, salesOrderId: string) {
    await this.lockOrder(tx, salesOrderId);
    const existing = await tx.invoice.findFirst({
      where: { salesOrderId, deletedAt: null, status: { not: 'CANCELLED' } },
      orderBy: { createdAt: 'asc' },
    });
    if (existing) {
      await this.linkOrderSerials(tx, existing);
      return { invoice: existing, created: false };
    }
    return { invoice: await this.fromSalesOrderIn(tx, userId, salesOrderId, {}), created: true };
  }

  /**
   * Put the order's sold units that are on no invoice onto this one, and start
   * their warranty from its date. An invoice can be raised before the goods go
   * out, and the units are only named when they do.
   */
  async linkOrderSerials(
    tx: Prisma.TransactionClient,
    invoice: { id: string; salesOrderId: string | null; issueDate: Date },
  ) {
    if (!invoice.salesOrderId) return;
    const units = await tx.productUnit.findMany({
      where: { salesOrderId: invoice.salesOrderId, invoiceId: null, status: 'SOLD' },
      include: { product: { select: { warrantyMonths: true, performanceWarrantyMonths: true } } },
    });
    for (const unit of units) {
      await tx.productUnit.update({
        where: { id: unit.id },
        data: { invoiceId: invoice.id, ...warrantyFrom(invoice.issueDate, unit.product) },
      });
    }
  }

  /**
   * Take every serial number off an invoice that no longer counts.
   *
   * Units that went out on a sales order stay sold: the goods left with the
   * order, not with the paper, so they only lose the link and the warranty that
   * came from it (and move to the order's other invoice if there is one). Units
   * sold by the invoice itself go back into stock, and are returned so that
   * restoring the invoice can take them out again.
   */
  private async releaseSerials(tx: Prisma.TransactionClient, invoice: { id: string }) {
    const units = await tx.productUnit.findMany({
      where: { invoiceId: invoice.id },
      select: { id: true, salesOrderId: true, status: true },
    });
    if (!units.length) return [];
    const soldHere = units.filter((u) => !u.salesOrderId && u.status === 'SOLD').map((u) => u.id);

    await tx.productUnit.updateMany({
      where: { id: { in: units.map((u) => u.id) } },
      data: { invoiceId: null, warrantyStartDate: null, warrantyEndDate: null, performanceWarrantyEndDate: null },
    });
    if (soldHere.length) {
      await tx.productUnit.updateMany({ where: { id: { in: soldHere } }, data: { status: 'IN_STOCK' } });
    }

    for (const salesOrderId of new Set(units.map((u) => u.salesOrderId).filter((x): x is string => !!x))) {
      const other = await tx.invoice.findFirst({
        where: { salesOrderId, id: { not: invoice.id }, deletedAt: null, status: { not: 'CANCELLED' } },
        orderBy: { createdAt: 'asc' },
      });
      if (other) await this.linkOrderSerials(tx, other);
    }
    return soldHere;
  }

  /** `fromSalesOrder` as part of the caller's transaction. */
  async fromSalesOrderIn(
    tx: Prisma.TransactionClient,
    userId: string,
    salesOrderId: string,
    opts: { percent?: number; dueDate?: string },
  ) {
    await this.lockOrder(tx, salesOrderId);
    const so = await tx.salesOrder.findUnique({ relationLoadStrategy: 'join',
      where: { id: salesOrderId },
      include: { items: { include: { product: true } } },
    });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status === 'CANCELLED') throw new BadRequestException('Cannot invoice a cancelled order');

    const percent = opts.percent && opts.percent > 0 && opts.percent < 100 ? opts.percent : undefined;

    if (percent) {
      // Deposit invoice: a single line for X% of the order total
      return this.createIn(tx, userId, {
        type: 'SALE',
        clientId: so.clientId,
        salesOrderId: so.id,
        dueDate: opts.dueDate,
        items: [
          {
            description: `Deposit (${percent}%) on order ${so.number}`,
            quantity: 1,
            unitPrice: round2((Number(so.total) * percent) / 100),
          },
        ],
        notes: `Deposit invoice for sales order ${so.number}`,
      });
    }

    // Full invoice mirroring order lines (price snapshot from the order)
    const alreadyInvoiced = await tx.invoice.aggregate({
      where: { salesOrderId: so.id, deletedAt: null, status: { not: 'CANCELLED' } },
      _sum: { total: true },
    });
    const invoicedSoFar = Number(alreadyInvoiced._sum.total ?? 0);

    const inv = await this.createIn(tx, userId, {
      type: 'SALE',
      clientId: so.clientId,
      salesOrderId: so.id,
      dueDate: opts.dueDate,
      discountType: so.discountType,
      discountValue: Number(so.discountValue),
      shippingFee: Number(so.shippingFee),
      showSubItemsOnInvoice: so.showSubItemsOnInvoice,
      // Only top-level lines become invoice lines. A bundle's sub-items are
      // carried across as children of their parent (see linkSubItems below), so
      // the invoice total counts the bundle once rather than twice.
      items: so.items
        .filter((i) => !i.parentItemId)
        .map((i) => ({
          productId: i.productId ?? undefined,
          description: i.description ?? i.product?.name ?? 'Item',
          quantity: Number(i.quantity),
          unit: i.unit ?? undefined,
          unitPrice: Number(i.unitPrice),
          discountType: i.discountType ?? undefined,
          discountValue: Number(i.discountValue),
          isComposite: i.isComposite,
          // The order's price is the agreed price. Components are copied
          // afterwards by copyBundleSubItems, so re-deriving the bundle price
          // here would read an empty component list and bill zero.
          autoPrice: false,
          _sourceItemId: i.id,
        })),
      notes: invoicedSoFar > 0 ? `Final invoice for order ${so.number} (previously invoiced: ${invoicedSoFar})` : undefined,
    });

    await this.copyBundleSubItems(tx, so.items, inv.id);

    // Link serial units assigned at order confirmation and start their warranty clock
    await this.linkOrderSerials(tx, inv);

    // If a deposit was previously invoiced, register it as a credit line
    if (invoicedSoFar > 0) {
      await tx.invoiceItem.create({
        data: {
          invoiceId: inv.id,
          description: `Less: previously invoiced on ${so.number}`,
          quantity: 1,
          unitPrice: -invoicedSoFar,
          lineTotal: -invoicedSoFar,
        },
      });
      return tx.invoice.update({
        where: { id: inv.id },
        data: {
          subtotal: round2(Number(inv.subtotal) - invoicedSoFar),
          total: round2(Number(inv.total) - invoicedSoFar),
        },
      });
    }
    return inv;
  }

  /** Set an installment plan on an invoice. */
  async setSchedule(userId: string, invoiceId: string, installments: { dueDate: string; amount: number }[]) {
    const inv = await this.prisma.invoice.findUnique({ where: { id: invoiceId } });
    if (!inv) throw new NotFoundException('Invoice not found');
    const sum = round2(installments.reduce((s, i) => s + i.amount, 0));
    if (Math.abs(sum - Number(inv.total)) > 0.01)
      throw new BadRequestException(`Installments (${sum}) must sum to the invoice total (${inv.total})`);

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentSchedule.deleteMany({ where: { invoiceId } });
      await tx.paymentSchedule.createMany({
        data: installments.map((i, idx) => ({
          invoiceId,
          installmentNo: idx + 1,
          dueDate: new Date(i.dueDate),
          amount: i.amount,
        })),
      });
      await this.markInstallments(tx, invoiceId, Number(inv.paidAmount));
    });
    await this.audit.log(userId, 'SET_SCHEDULE', 'Invoice', invoiceId, { installments: installments.length });
    return this.findOne(invoiceId);
  }

  async cancel(userId: string, id: string) {
    const inv = await this.prisma.invoice.findUnique({ relationLoadStrategy: 'join', where: { id }, include: { payments: true } });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (Number(inv.paidAmount) > 0) throw new BadRequestException('Invoice has payments — refund them first');
    await this.prisma.$transaction(async (tx) => {
      // Refused if money arrived since the check above.
      const cancelled = await tx.invoice.updateMany({
        where: { id, paidAmount: { lte: 0 } },
        data: { status: 'CANCELLED' },
      });
      if (!cancelled.count) throw new BadRequestException('Invoice has payments — refund them first');
      await this.releaseSerials(tx, inv);
    });
    await this.audit.log(userId, 'CANCEL', 'Invoice', id, { number: inv.number });
    return { success: true };
  }

  /** Recompute paid amount and status from payments; used by payments module. */
  async refreshPaymentStatus(tx: Prisma.TransactionClient, invoiceId: string) {
    const inv = await tx.invoice.findUnique({ relationLoadStrategy: 'join',
      where: { id: invoiceId },
      include: { payments: { where: { deletedAt: null } } },
    });
    if (!inv) return;
    // Money in settles a sale, money out a purchase; the other way is money given back.
    const settles = inv.type === 'PURCHASE' ? 'OUTGOING' : 'INCOMING';
    const paid = round2(
      inv.payments.reduce(
        (s, p) => s + ((p.direction === settles ? 1 : -1) * Number(p.amount) * Number(p.exchangeRate)) / Number(inv.exchangeRate || 1),
        0,
      ),
    );
    let status = inv.status;
    if (inv.status !== 'CANCELLED') {
      if (paid >= Number(inv.total) - 0.01) status = 'PAID';
      else if (paid > 0) status = 'PARTIALLY_PAID';
      else if (inv.dueDate && inv.dueDate < new Date()) status = 'OVERDUE';
      else status = 'UNPAID';
    }
    await tx.invoice.update({ where: { id: invoiceId }, data: { paidAmount: paid, status } });
    await this.markInstallments(tx, invoiceId, paid);
  }

  /** Installments are covered in order by what has been paid, whatever changed it. */
  private async markInstallments(tx: Prisma.TransactionClient, invoiceId: string, paid: number) {
    const schedules = await tx.paymentSchedule.findMany({ where: { invoiceId }, orderBy: { installmentNo: 'asc' } });
    let left = paid;
    for (const s of schedules) {
      const covered = left >= Number(s.amount) - 0.01;
      left = covered ? left - Number(s.amount) : 0;
      if (covered && s.status !== 'PAID') {
        await tx.paymentSchedule.update({ where: { id: s.id }, data: { status: 'PAID', paidAt: new Date() } });
      } else if (!covered && s.status === 'PAID') {
        await tx.paymentSchedule.update({ where: { id: s.id }, data: { status: 'PENDING', paidAt: null } });
      }
    }
  }

  async remove(userId: string, id: string) {
    const inv = await this.prisma.invoice.findUnique({ where: { id } });
    if (!inv) throw new NotFoundException('Invoice not found');

    const [payments, refunds] = await Promise.all([
      this.prisma.payment.count({ where: { invoiceId: id, deletedAt: null } }),
      this.prisma.refund.count({ where: { invoiceId: id, deletedAt: null } }),
    ]);

    if (payments > 0 || refunds > 0) {
      const parts: string[] = [];
      if (payments > 0) parts.push(`${payments} payment(s)`);
      if (refunds > 0) parts.push(`${refunds} refund(s)`);
      throw new BadRequestException(
        `Cannot delete invoice "${inv.number}" because it has existing relations (${parts.join(', ')}).`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.invoice.updateMany({ where: { id, deletedAt: null }, data: { deletedAt: new Date() } });
      if (!deleted.count) throw new BadRequestException('Invoice is already deleted');
      const releasedUnits = await this.releaseSerials(tx, inv);
      // Written with the delete, not after it: restoring reads it back.
      await tx.auditLog.create({
        data: { userId, action: 'DELETE', entity: 'Invoice', entityId: id, details: { number: inv.number, releasedUnits } },
      });
    });
    return { success: true };
  }

  async restore(userId: string, id: string) {
    const inv = await this.prisma.invoice.findUnique({ where: { id } });
    if (!inv) throw new NotFoundException('Invoice not found');
    await this.prisma.$transaction(async (tx) => {
      const restored = await tx.invoice.updateMany({ where: { id, deletedAt: { not: null } }, data: { deletedAt: null } });
      if (!restored.count || inv.status === 'CANCELLED') return;

      const deletion = await tx.auditLog.findFirst({
        where: { entity: 'Invoice', entityId: id, action: 'DELETE' },
        orderBy: { createdAt: 'desc' },
      });
      const ids = (deletion?.details as { releasedUnits?: string[] } | null)?.releasedUnits ?? [];
      if (ids.length) {
        const units = await tx.productUnit.findMany({
          where: { id: { in: ids }, status: 'IN_STOCK', invoiceId: null, salesOrderId: null },
          include: { product: { select: { warrantyMonths: true, performanceWarrantyMonths: true } } },
        });
        if (units.length !== ids.length)
          throw new BadRequestException(
            'A serial number on this invoice has been sold or moved since it was deleted, so it cannot be restored',
          );
        for (const unit of units) {
          await tx.productUnit.update({
            where: { id: unit.id },
            data: { status: 'SOLD', invoiceId: id, ...warrantyFrom(inv.issueDate, unit.product) },
          });
        }
      }
      await this.linkOrderSerials(tx, inv);
    });
    await this.audit.log(userId, 'RESTORE', 'Invoice', id, { number: inv.number });
    return { success: true };
  }
}
