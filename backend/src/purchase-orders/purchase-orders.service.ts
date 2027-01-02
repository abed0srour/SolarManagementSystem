import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { editedDate } from '../common/edited-date';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { StockService } from '../inventory/stock.service';
import { round2 } from '../common/calc';
import { dateWhere } from '../common/date-range';
import { applyWeightedAverageCost } from '../common/costing';
import { isFullyReceived, receiptDiscrepancies, statusChangeBlocker } from '../common/receiving';
import { isUnused, SafeDeleteResult, UsageReport, usedBy } from '../common/safe-delete';
import { assertSameRequest, recordOnce } from '../common/repeat-payment';
import type { PurchaseOrderDto, UpdatePurchaseOrderDto } from './purchase-orders.controller';

/**
 * Money left stranded by re-pricing an order below what has been paid on it.
 *
 * Editing a purchase order used to ignore its payments entirely, so an order
 * created wrong, paid, and then corrected kept the original payment against
 * the new smaller total — `paidAmount` sitting above the bill with nothing to
 * explain it. Nothing surfaced it either: the per-order balance clamps at
 * zero, so the order read as simply PAID, and only the supplier's account
 * came out short.
 *
 * Pure and exported so the rule can be tested without a database, and so the
 * figure in the error message is the same one the check used.
 */
export function strandedByReprice(po: { paidAmount: any; returnedAmount?: any }, newTotal: number): number {
  const bill = round2(newTotal - Number(po.returnedAmount ?? 0));
  return Math.max(0, round2(Number(po.paidAmount) - bill));
}

type ReceiveInput = {
  lines: { productId: string; quantity: number; serialNumbers?: string[]; manufactureDate?: string }[];
  notes?: string;
  requestId?: string;
};

@Injectable()
export class PurchaseOrdersService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    private stock: StockService,
  ) {}

  /**
   * UNPAID / PARTIALLY_PAID / PAID derived from paidAmount vs what we still
   * owe. Goods sent back to the supplier reduce the bill, so the yardstick is
   * `total - returnedAmount`, not the original total — a fully returned PO is
   * settled even though nothing was ever paid on it.
   */
  private paymentStatus(po: { total: any; paidAmount: any; returnedAmount?: any }) {
    const total = round2(Number(po.total) - Number(po.returnedAmount ?? 0));
    const paid = Number(po.paidAmount);
    if (total <= 0.01) return 'PAID';
    if (paid >= total - 0.01) return 'PAID';
    if (paid > 0) return 'PARTIALLY_PAID';
    return 'UNPAID';
  }

  /** What is still owed on the PO after returns and payments. */
  private remainingAmount(po: { total: any; paidAmount: any; returnedAmount?: any }) {
    return Math.max(0, round2(Number(po.total) - Number(po.returnedAmount ?? 0) - Number(po.paidAmount)));
  }

  /**
   * Delivery cost is billed once for the whole shipment but must land on
   * each unit's cost price, so it's split evenly across every unit ordered
   * on the PO: e.g. $100 delivery / 200 units ordered = $0.50/unit, added
   * to that unit's purchase cost when it's received (see applyWeightedAverageCost).
   */
  private deliveryCostPerUnit(po: { hasDeliveryCost: boolean; deliveryCost: any; items: { quantity: number }[] }) {
    if (!po.hasDeliveryCost) return 0;
    const totalQty = po.items.reduce((s, i) => s + i.quantity, 0);
    return totalQty > 0 ? Number(po.deliveryCost) / totalQty : 0;
  }

  /**
   * Whether this purchase order can still be cancelled, and if not, why.
   *
   * A purchase order can be cancelled before goods are received and before
   * any payment is made. What makes it uncancellable:
   *  - ALREADY_CANCELLED: already cancelled
   *  - HAS_RECEIPTS: goods have been received (receivedQty > 0 or goodsReceipts exist)
   *  - HAS_PAYMENTS: payments have been made against this order (paidAmount > 0 or payments exist)
   */
  private cancelInfo(po: {
    status: string;
    paidAmount?: any;
    items?: { receivedQty: number }[];
    goodsReceipts?: any[];
    payments?: any[];
  }): { cancellable: boolean; cancelBlockedReason: string | null } {
    const hasReceipts =
      (po.items ?? []).some((i) => i.receivedQty > 0) || (po.goodsReceipts ?? []).length > 0;
    const hasPayments =
      Number(po.paidAmount ?? 0) > 0 || (po.payments ?? []).length > 0;

    const reason =
      po.status === 'CANCELLED'
        ? 'ALREADY_CANCELLED'
        : po.status === 'CLOSED'
        ? 'CLOSED'
        : hasReceipts
        ? 'HAS_RECEIPTS'
        : hasPayments
        ? 'HAS_PAYMENTS'
        : null;

    return { cancellable: reason === null, cancelBlockedReason: reason };
  }

  async findAll(query: {
    search?: string;
    status?: string;
    paymentStatus?: string;
    supplierId?: string;
    from?: string;
    to?: string;
    page?: number;
    pageSize?: number;
    archived?: string;
  }) {
    const where: Prisma.PurchaseOrderWhereInput =
      query.archived === 'true' ? { deletedAt: { not: null } } : { deletedAt: null };
    if (query.status) where.status = query.status as any;
    // Purchase history for a date or a span of them. `createdAt` is when the
    // order was raised; `expectedDelivery` is a promise, not a record of what
    // happened, so it is the wrong column to slice history by.
    Object.assign(where, dateWhere('createdAt', query.from, query.to));
    if (query.paymentStatus) {
      /*
       * What is owed depends on returns (total minus returned), which the
       * database cannot subtract inside a filter, so the same rule the list
       * shows decides here.
       */
      const candidates = await this.prisma.purchaseOrder.findMany({
        where: { deletedAt: where.deletedAt },
        select: { id: true, total: true, paidAmount: true, returnedAmount: true },
      });
      where.id = { in: candidates.filter((c) => this.paymentStatus(c) === query.paymentStatus).map((c) => c.id) };
      // A cancelled order is owed nothing.
      if (query.paymentStatus === 'UNPAID' && !query.status) where.status = { not: 'CANCELLED' };
    }
    if (query.supplierId) where.supplierId = query.supplierId;
    if (query.search) {
      where.OR = [
        { number: { contains: query.search, mode: 'insensitive' } },
        { supplier: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const totalPromise = this.prisma.purchaseOrder.count({ where });
    return this.prisma.purchaseOrder
      .findMany({ relationLoadStrategy: 'join',
        where,
        include: {
          supplier: { select: { name: true } },
          items: true,
          goodsReceipts: true,
          payments: { where: { deletedAt: null } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      })
      .then(async (items) => ({
        items: items.map((po) => {
          const { cancellable, cancelBlockedReason } = this.cancelInfo(po);
          return {
            ...po,
            paymentStatus: this.paymentStatus(po),
            remainingAmount: this.remainingAmount(po),
            cancellable,
            cancelBlockedReason,
          };
        }),
        total: await totalPromise,
        page,
        pageSize,
      }));
  }

  async findOne(id: string) {
    const po = await this.prisma.purchaseOrder.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        supplier: true,
        warehouse: true,
        items: { include: { product: { select: { sku: true, name: true, trackSerials: true } } } },
        goodsReceipts: { include: { createdBy: { select: { name: true } } }, orderBy: { receivedAt: 'desc' } },
        invoices: { where: { deletedAt: null }, select: { id: true, number: true, status: true, total: true, paidAmount: true } },
        payments: { where: { deletedAt: null }, orderBy: { paymentDate: 'desc' }, select: { id: true, number: true, direction: true, amount: true, method: true, paymentDate: true, reference: true } },
        returns: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          select: { id: true, number: true, status: true, refundMethod: true, totalAmount: true, creditNoteRef: true, createdAt: true },
        },
        createdBy: { select: { name: true } },
      },
    });
    if (!po) throw new NotFoundException('Purchase order not found');
    const { cancellable, cancelBlockedReason } = this.cancelInfo(po);
    return {
      ...po,
      paymentStatus: this.paymentStatus(po),
      remainingAmount: this.remainingAmount(po),
      deliveryCostPerUnit: this.deliveryCostPerUnit(po),
      cancellable,
      cancelBlockedReason,
    };
  }

  /** Receiving, returns and costs all find a line by its product, and costs are kept in USD. */
  private assertOrderable(dto: { items?: { productId: string }[]; currency?: string; exchangeRate?: number }) {
    if ((dto.currency && dto.currency !== 'USD') || (dto.exchangeRate !== undefined && Number(dto.exchangeRate) !== 1))
      throw new BadRequestException('Purchase orders are in USD only');
    const ids = (dto.items ?? []).map((i) => i.productId);
    if (new Set(ids).size !== ids.length)
      throw new BadRequestException('Each product may only appear once on a purchase order');
  }

  async create(userId: string, dto: PurchaseOrderDto) {
    this.assertOrderable(dto);
    let warehouseId = dto.warehouseId;
    if (!warehouseId) {
      const warehouses = await this.prisma.warehouse.findMany({ select: { id: true } });
      if (warehouses.length === 1) {
        warehouseId = warehouses[0].id;
      } else if (warehouses.length > 1) {
        throw new BadRequestException('Please select a warehouse');
      }
    }

    const items = dto.items.map((i: any) => ({
      productId: i.productId,
      quantity: i.quantity,
      unitCost: i.unitCost,
      lineTotal: round2(i.quantity * i.unitCost),
    }));
    const subtotal = round2(items.reduce((s: number, i: any) => s + i.lineTotal, 0));
    const hasDeliveryCost = !!dto.hasDeliveryCost;
    const deliveryCost = hasDeliveryCost ? round2(Number(dto.deliveryCost) || 0) : 0;
    const total = round2(subtotal + deliveryCost);
    const number = await this.numbering.next('PURCHASE_ORDER');
    const po = await this.prisma.purchaseOrder.create({
      data: {
        number,
        supplierId: dto.supplierId,
        warehouseId,
        status: dto.status ?? 'DRAFT',
        expectedDelivery: dto.expectedDelivery ? new Date(dto.expectedDelivery) : undefined,
        currency: dto.currency ?? 'USD',
        exchangeRate: dto.exchangeRate ?? 1,
        subtotal,
        hasDeliveryCost,
        deliveryCost,
        total,
        notes: dto.notes,
        createdById: userId,
        items: { create: items },
      },
      include: { items: true },
    });
    await this.audit.log(userId, 'CREATE', 'PurchaseOrder', po.id, { number });
    return po;
  }

  async update(userId: string, id: string, dto: UpdatePurchaseOrderDto) {
    this.assertOrderable(dto);
    const po = await this.prisma.$transaction(async (tx) => {
      const existing = await this.lockOrder(tx, id);
      if (!['DRAFT', 'SENT'].includes(existing.status) || this.hasReceipts(existing))
        throw new BadRequestException('Only draft/sent purchase orders can be edited');

      let itemsData = undefined as any;
      let subtotal = Number(existing.subtotal);
      if (dto.items) {
        const items = dto.items.map((i: any) => ({
          productId: i.productId,
          quantity: i.quantity,
          unitCost: i.unitCost,
          lineTotal: round2(i.quantity * i.unitCost),
        }));
        subtotal = round2(items.reduce((s: number, i: any) => s + i.lineTotal, 0));
        itemsData = { deleteMany: {}, create: items };
      }
      const hasDeliveryCost = dto.hasDeliveryCost ?? existing.hasDeliveryCost;
      const deliveryCost = hasDeliveryCost ? round2(Number(dto.deliveryCost ?? existing.deliveryCost) || 0) : 0;
      const total = round2(subtotal + deliveryCost);

      /*
       * Refuse to re-price the order below what has already been paid on it.
       *
       * `pay()` has always refused to overpay an order; this is the same rule
       * approached from the other side, and its absence was the way round it —
       * pay the right amount, then shrink the order underneath the payment. The
       * money does not disappear, it just stops being attached to anything the
       * order can explain, and the supplier's balance quietly drops by the
       * difference.
       *
       * Refused rather than adjusted, because only the operator knows which of
       * the two figures is wrong: the payment may have been mistyped, or it may
       * be a genuine deposit that belongs on the supplier's account instead of
       * this order.
       */
      const stranded = strandedByReprice(existing, total);
      if (stranded > 0) {
        throw new BadRequestException(
          `${Number(existing.paidAmount).toFixed(2)} has already been paid on ${existing.number}, so it cannot be re-priced to ` +
            `${total.toFixed(2)} — that would leave ${stranded.toFixed(2)} paid against nothing. ` +
            `Correct or remove the payment first, then edit the order.`,
        );
      }

      return tx.purchaseOrder.update({
        where: { id },
        data: {
          supplierId: dto.supplierId,
          warehouseId: dto.warehouseId,
          status: dto.status,
          expectedDelivery: editedDate(dto.expectedDelivery),
          currency: dto.currency,
          exchangeRate: dto.exchangeRate,
          notes: dto.notes,
          subtotal,
          hasDeliveryCost,
          deliveryCost,
          total,
          ...(itemsData ? { items: itemsData } : {}),
        },
        include: { items: true },
      });
    });
    await this.audit.log(userId, 'UPDATE', 'PurchaseOrder', id);
    return po;
  }

  /**
   * Receive goods against a PO. lines: [{ productId, quantity, serialNumbers?, manufactureDate? }]
   * Adds stock, registers serial-numbered units, flags discrepancies.
   */
  async receive(
    userId: string,
    id: string,
    dto: ReceiveInput,
  ) {
    return recordOnce(
      () => this.repeatOfReceipt(id, dto),
      () => this.recordReceipt(userId, id, dto),
    );
  }

  /** The order as it stands, if this delivery is already recorded on it. */
  private async repeatOfReceipt(id: string, dto: ReceiveInput) {
    if (!dto.requestId) return null;
    const receipt = await this.prisma.goodsReceipt.findUnique({ where: { id: dto.requestId } });
    if (!receipt) return null;
    const contents = (lines: ReceiveInput['lines']) =>
      lines.map((l) => `${l.productId}:${l.quantity}:${[...(l.serialNumbers ?? [])].sort().join()}`).sort().join('|');
    if (receipt.purchaseOrderId !== id || contents(receipt.items as ReceiveInput['lines']) !== contents(dto.lines)) {
      throw new ConflictException(
        'A delivery was already recorded from this screen. Check what has been received, then press again if this is another one.',
      );
    }
    return {
      ...(await this.findOne(id)),
      receiptDiscrepancies: receipt.discrepancies ? receipt.discrepancies.split('; ') : [],
      alreadyReceived: true,
    };
  }

  private async recordReceipt(userId: string, id: string, dto: ReceiveInput) {
    const po = await this.prisma.purchaseOrder.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: { items: true },
    });
    if (!po) throw new NotFoundException('Purchase order not found');
    if (['RECEIVED', 'CLOSED', 'CANCELLED'].includes(po.status))
      throw new BadRequestException(`Cannot receive against a ${po.status} order`);

    let discrepancies: string[] = [];
    const deliveryCostPerUnit = this.deliveryCostPerUnit(po);

    await this.prisma.$transaction(async (tx) => {
      // Touching the PO row takes its row lock: a second receipt for the same
      // order waits here, then re-reads the counts the first one committed.
      // Without it two concurrent receipts both pass the check on stale counts.
      const locked = await tx.purchaseOrder.update({ where: { id }, data: { total: { increment: 0 } }, select: { status: true } });
      if (['RECEIVED', 'CLOSED', 'CANCELLED'].includes(locked.status))
        throw new BadRequestException(`Cannot receive against a ${locked.status} order`);
      const items = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: id } });
      discrepancies = receiptDiscrepancies(items, dto.lines);
      const products = await tx.product.findMany({
        where: { id: { in: items.map((i) => i.productId) } },
        select: { id: true, name: true, trackSerials: true, isService: true },
      });

      for (const line of dto.lines) {
        const item = items.find((i) => i.productId === line.productId);
        // Stock for something never ordered would arrive with no cost.
        if (!item) throw new BadRequestException('One of these products is not on the purchase order');
        if (line.serialNumbers && line.serialNumbers.length !== line.quantity) {
          throw new BadRequestException(
            `Product #${line.productId}: ${line.serialNumbers.length} serials provided for ${line.quantity} units`,
          );
        }
        const product = products.find((p) => p.id === line.productId);
        if (product?.trackSerials && !product.isService && !line.serialNumbers?.length) {
          throw new BadRequestException(`Scan the serial numbers for ${product.name}`);
        }

        if (item) {
          // Must run before adjustStock so on-hand quantity is pre-receipt.
          await applyWeightedAverageCost(tx, {
            productId: line.productId,
            receivedQty: line.quantity,
            receivedUnitCost: round2(Number(item.unitCost) + deliveryCostPerUnit),
            userId,
            source: po.number,
            deliveryCostPerUnit,
          });
        }

        await this.stock.adjustStock(tx, {
          productId: line.productId,
          warehouseId: po.warehouseId,
          delta: line.quantity,
          type: 'IN',
          userId,
          reason: `Goods received on ${po.number}`,
          refType: 'PurchaseOrder',
          refId: po.id,
        });

        if (line.serialNumbers?.length) {
          await this.stock.registerUnits(tx, {
            productId: line.productId,
            warehouseId: po.warehouseId,
            serialNumbers: line.serialNumbers,
            purchaseOrderId: po.id,
            manufactureDate: line.manufactureDate ? new Date(line.manufactureDate) : undefined,
          });
        }

        if (item) {
          await tx.purchaseOrderItem.update({
            where: { id: item.id },
            data: { receivedQty: { increment: line.quantity } },
          });
        }
      }

      await tx.goodsReceipt.create({
        data: {
          id: dto.requestId,
          purchaseOrderId: po.id,
          notes: dto.notes,
          discrepancies: discrepancies.length ? discrepancies.join('; ') : null,
          items: dto.lines as any,
          createdById: userId,
        },
      });

      const updatedItems = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: id } });
      const fullyReceived = isFullyReceived(updatedItems);
      await tx.purchaseOrder.update({
        where: { id },
        data: { status: fullyReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED' },
      });
    });

    await this.audit.log(userId, 'RECEIVE', 'PurchaseOrder', id, { lines: dto.lines.length, discrepancies });
    return { ...(await this.findOne(id)), receiptDiscrepancies: discrepancies };
  }

  /**
   * Record a supplier payment against this PO. Payments can be made at any
   * time (deposit, partial, or full) and are also visible on the Payments page
   * as OUTGOING payments.
   */
  async pay(
    userId: string,
    id: string,
    dto: { amount: number; method: string; reference?: string; notes?: string; paymentDate?: string; requestId?: string },
  ) {
    return recordOnce(
      () => this.repeatOfPayment(id, dto),
      () => this.recordPayment(userId, id, dto),
    );
  }

  /** The order as it stands, if this request has already paid it. */
  private async repeatOfPayment(id: string, dto: { amount: number; method: string; requestId?: string }) {
    if (!dto.requestId) return null;
    const p = await this.prisma.payment.findUnique({ where: { id: dto.requestId } });
    if (!p) return null;
    assertSameRequest([p], dto.amount, p.method === dto.method && p.purchaseOrderId === id);
    return this.findOne(id);
  }

  private async recordPayment(
    userId: string,
    id: string,
    dto: { amount: number; method: string; reference?: string; notes?: string; paymentDate?: string; requestId?: string },
  ) {
    const po = await this.prisma.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw new NotFoundException('Purchase order not found');
    if (po.status === 'CANCELLED') throw new BadRequestException('Cannot pay a cancelled purchase order');
    // Returned goods are no longer payable, so they come off the balance.
    const remaining = this.remainingAmount(po);
    if (dto.amount > remaining + 0.01)
      throw new BadRequestException(`Payment exceeds remaining balance (${remaining.toFixed(2)})`);

    const number = await this.numbering.next('PAYMENT');
    await this.prisma.$transaction(async (tx) => {
      // Lock the order and measure again: two payments can both pass the check above.
      const locked = await tx.purchaseOrder.updateMany({
        where: { id, status: { not: 'CANCELLED' } },
        data: { paidAmount: { increment: 0 } },
      });
      if (!locked.count) throw new BadRequestException('Cannot pay a cancelled purchase order');
      const left = this.remainingAmount((await tx.purchaseOrder.findUnique({ where: { id } }))!);
      if (dto.amount > left + 0.01)
        throw new BadRequestException(`Payment exceeds remaining balance (${left.toFixed(2)})`);
      await tx.payment.create({
        data: {
          id: dto.requestId,
          number,
          direction: 'OUTGOING',
          purchaseOrderId: po.id,
          supplierId: po.supplierId,
          method: dto.method as any,
          amount: dto.amount,
          currency: po.currency,
          exchangeRate: po.exchangeRate,
          paymentDate: dto.paymentDate ? new Date(dto.paymentDate) : new Date(),
          reference: dto.reference,
          notes: dto.notes ?? `Payment on ${po.number}`,
          createdById: userId,
        },
      });
      await tx.purchaseOrder.update({
        where: { id },
        data: { paidAmount: { increment: dto.amount } },
      });
    });
    await this.audit.log(userId, 'PAY', 'PurchaseOrder', id, { number: po.number, amount: dto.amount });
    return this.findOne(id);
  }

  /**
   * The order with its row locked until the transaction ends, so that editing,
   * cancelling, receiving and paying it happen one at a time.
   */
  private async lockOrder(tx: Prisma.TransactionClient, id: string) {
    const locked = await tx.purchaseOrder.updateMany({ where: { id }, data: { total: { increment: 0 } } });
    if (!locked.count) throw new NotFoundException('Purchase order not found');
    return (await tx.purchaseOrder.findUnique({
      where: { id },
      include: { items: true, goodsReceipts: true, payments: { where: { deletedAt: null } } },
    }))!;
  }

  private hasReceipts(po: { items?: { receivedQty: number }[]; goodsReceipts?: unknown[] }) {
    return (po.items ?? []).some((i) => i.receivedQty > 0) || (po.goodsReceipts ?? []).length > 0;
  }

  async cancel(userId: string, id: string) {
    const { number, updated } = await this.prisma.$transaction(async (tx) => {
      const po = await this.lockOrder(tx, id);
      if (po.status === 'CANCELLED') throw new BadRequestException('Purchase order already cancelled');
      const blocked = statusChangeBlocker(po.status, 'CANCELLED', false);
      if (blocked) throw new BadRequestException(blocked);
      if (this.hasReceipts(po)) throw new BadRequestException('Cannot cancel a purchase order with received goods');
      if (Number(po.paidAmount ?? 0) > 0 || (po.payments ?? []).length > 0) {
        throw new BadRequestException('Cannot cancel a purchase order with recorded payments');
      }
      return {
        number: po.number,
        updated: await tx.purchaseOrder.update({ where: { id }, data: { status: 'CANCELLED' } }),
      };
    });
    await this.audit.log(userId, 'CANCEL', 'PurchaseOrder', id, { number });
    return updated;
  }

  async setStatus(userId: string, id: string, status: string) {
    const allowed = ['DRAFT', 'SENT', 'CLOSED', 'CANCELLED'];
    if (!allowed.includes(status)) throw new BadRequestException(`Status must be one of ${allowed.join(', ')}`);
    if (status === 'CANCELLED') {
      return this.cancel(userId, id);
    }
    const po = await this.prisma.$transaction(async (tx) => {
      const current = await this.lockOrder(tx, id);
      const blocked = statusChangeBlocker(current.status, status, this.hasReceipts(current));
      if (blocked) throw new BadRequestException(blocked);
      return tx.purchaseOrder.update({ where: { id }, data: { status: status as any } });
    });
    await this.audit.log(userId, 'STATUS_CHANGE', 'PurchaseOrder', id, { status });
    return po;
  }

  private async orderUsage(id: string) {
    const [goodsReceipts, payments, returns, units, invoices, stockMovements] = await Promise.all([
      this.prisma.goodsReceipt.count({ where: { purchaseOrderId: id } }),
      this.prisma.payment.count({ where: { purchaseOrderId: id, deletedAt: null } }),
      this.prisma.supplierReturn.count({ where: { purchaseOrderId: id, deletedAt: null } }),
      this.prisma.productUnit.count({ where: { purchaseOrderId: id } }),
      this.prisma.invoice.count({ where: { purchaseOrderId: id, deletedAt: null } }),
      this.prisma.stockMovement.count({ where: { refType: 'PurchaseOrder', refId: id } }),
    ]);
    return { goodsReceipts, payments, returns, units, invoices, stockMovements };
  }

  /** Can this purchase order be deleted outright? `remove()` re-checks server-side. */
  async usage(id: string): Promise<UsageReport> {
    const po = await this.prisma.purchaseOrder.findUnique({ where: { id }, select: { status: true } });
    if (!po) throw new NotFoundException('Purchase order not found');
    const counts = await this.orderUsage(id);
    return {
      used: !isUnused(counts),
      usedBy: usedBy(counts),
      blockedReason: po.status === 'CANCELLED' ? undefined : 'NOT_CANCELLED',
    };
  }

  /**
   * Delete a cancelled purchase order: permanently (PURGED) when nothing came of it
   * (no receipts, no payments, etc.), or archived (ARCHIVED) when it left history behind.
   * See `common/safe-delete.ts`.
   */
  async remove(userId: string, id: string): Promise<SafeDeleteResult> {
    const po = await this.prisma.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw new NotFoundException('Purchase order not found');
    if (po.deletedAt) throw new BadRequestException('Purchase order is already deleted');
    if (po.status !== 'CANCELLED')
      throw new BadRequestException('Only a cancelled purchase order can be deleted — cancel it first');

    const counts = await this.orderUsage(id);
    if (!isUnused(counts)) {
      const used = usedBy(counts);
      const parts = Object.entries(used).map(([k, v]) => `${v} ${k}`);
      throw new BadRequestException(
        `Cannot delete purchase order "${po.number}" because it has existing relations (${parts.join(', ')}).`,
      );
    }

    // Items cascade with the order.
    await this.prisma.purchaseOrder.delete({ where: { id } });
    await this.audit.log(userId, 'PURGE', 'PurchaseOrder', id, { number: po.number });
    return { success: true, mode: 'PURGED', usedBy: {} };
  }

  /** Bring an archived purchase order back into the active list. */
  async restore(userId: string, id: string) {
    const po = await this.prisma.purchaseOrder.findUnique({ where: { id } });
    if (!po) throw new NotFoundException('Purchase order not found');
    if (!po.deletedAt) return { success: true, alreadyActive: true };
    await this.prisma.purchaseOrder.update({ where: { id }, data: { deletedAt: null } });
    await this.audit.log(userId, 'RESTORE', 'PurchaseOrder', id, { number: po.number });
    return { success: true, alreadyActive: false };
  }
}
