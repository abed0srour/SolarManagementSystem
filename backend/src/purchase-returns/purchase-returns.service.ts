import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { StockService } from '../inventory/stock.service';
import { round2 } from '../common/calc';

interface ReturnLine {
  productId: string;
  quantity: number;
  unitCost?: number;
  serialNumbers?: string[];
  reason?: string;
}

interface CreateReturnDto {
  requestId?: string;
  purchaseOrderId: string;
  items: ReturnLine[];
  refundMethod?: 'CASH' | 'WHISH' | 'OMT' | 'CREDIT_NOTE';
  creditNoteRef?: string;
  notes?: string;
  refundDate?: string;
}

/** What a request sends back, to tell a repeat from a different request. */
const sentBack = (lines: ReturnLine[]) => JSON.stringify(lines.map((l) => `${l.productId}x${l.quantity}`).sort());

/**
 * A cancelled return is taken off the list and keeps its reason at the end of the notes. The marker also tells it
 * from a return deleted before deleting was refused, which was never reversed.
 */
const CANCELLED_MARK = 'Return cancelled: ';
const isCancelled = (ret: { deletedAt: Date | null; notes: string | null }) =>
  !!ret.deletedAt && !!ret.notes?.includes(CANCELLED_MARK);

/** The note on the supplier's money coming back, which is also how cancelling finds that payment. */
const refundNote = (returnNumber: string, orderNumber: string) => `Refund from supplier on ${returnNumber} (${orderNumber})`;

/**
 * Returning goods to the supplier — the mirror image of a goods receipt.
 * Stock leaves the warehouse, the serial units are retired, and the money we
 * paid comes back either as a real payment or as a credit note against the PO.
 */
@Injectable()
export class PurchaseReturnsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    private stock: StockService,
  ) {}

  findAll(query: {
    supplierId?: string;
    purchaseOrderId?: string;
    status?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }) {
    const where: Prisma.SupplierReturnWhereInput =
      query.status === 'CANCELLED'
        ? { deletedAt: { not: null }, notes: { contains: CANCELLED_MARK } }
        : { deletedAt: null };
    if (query.supplierId) where.supplierId = query.supplierId;
    if (query.purchaseOrderId) where.purchaseOrderId = query.purchaseOrderId;
    if (query.status && query.status !== 'CANCELLED') where.status = query.status as any;
    if (query.search) {
      where.OR = [
        { number: { contains: query.search, mode: 'insensitive' } },
        { creditNoteRef: { contains: query.search, mode: 'insensitive' } },
        { supplier: { name: { contains: query.search, mode: 'insensitive' } } },
        { purchaseOrder: { number: { contains: query.search, mode: 'insensitive' } } },
      ];
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const totalPromise = this.prisma.supplierReturn.count({ where });
    return this.prisma.supplierReturn
      .findMany({
        relationLoadStrategy: 'join',
        where,
        include: {
          supplier: { select: { id: true, name: true } },
          purchaseOrder: { select: { id: true, number: true, currency: true } },
          warehouse: { select: { name: true } },
          createdBy: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      })
      .then(async (rows) => ({
        items: rows.map((r) => ({ ...r, cancelled: isCancelled(r) })),
        total: await totalPromise,
        page,
        pageSize,
      }));
  }

  async findOne(id: string) {
    const ret = await this.prisma.supplierReturn.findUnique({
      relationLoadStrategy: 'join',
      where: { id },
      include: {
        supplier: true,
        purchaseOrder: { select: { id: true, number: true, currency: true, total: true, paidAmount: true, returnedAmount: true } },
        warehouse: { select: { id: true, name: true } },
        createdBy: { select: { name: true } },
      },
    });
    if (!ret) throw new NotFoundException('Supplier return not found');
    // items is Json, so the product names have to be joined in by hand.
    const lines = (ret.items as unknown as ReturnLine[]) ?? [];
    const products = await this.prisma.product.findMany({
      where: { id: { in: lines.map((l) => l.productId) } },
      select: { id: true, sku: true, name: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    return {
      ...ret,
      cancelled: isCancelled(ret),
      items: lines.map((l) => ({ ...l, product: byId.get(l.productId) ?? null })),
    };
  }

  /**
   * What can still be sent back on a PO: everything received minus everything
   * already returned, with the in-stock serial units that came in on this PO.
   */
  async returnable(purchaseOrderId: string) {
    const po = await this.prisma.purchaseOrder.findUnique({
      relationLoadStrategy: 'join',
      where: { id: purchaseOrderId },
      include: {
        supplier: { select: { id: true, name: true } },
        warehouse: { select: { id: true, name: true } },
        items: { include: { product: { select: { sku: true, name: true, trackSerials: true, isService: true } } } },
      },
    });
    if (!po) throw new NotFoundException('Purchase order not found');

    const units = await this.prisma.productUnit.findMany({
      where: { purchaseOrderId, status: 'IN_STOCK' },
      select: { id: true, productId: true, serialNumber: true },
      orderBy: { serialNumber: 'asc' },
    });
    const serialsByProduct: Record<string, string[]> = {};
    for (const u of units) (serialsByProduct[u.productId] ??= []).push(u.serialNumber);

    return {
      id: po.id,
      number: po.number,
      status: po.status,
      currency: po.currency,
      supplier: po.supplier,
      warehouse: po.warehouse,
      total: po.total,
      paidAmount: po.paidAmount,
      returnedAmount: po.returnedAmount,
      items: po.items.map((i) => ({
        id: i.id,
        productId: i.productId,
        product: i.product,
        quantity: i.quantity,
        receivedQty: i.receivedQty,
        returnedQty: i.returnedQty,
        returnableQty: Math.max(0, i.receivedQty - i.returnedQty),
        unitCost: i.unitCost,
        availableSerials: serialsByProduct[i.productId] ?? [],
      })),
    };
  }

  /**
   * Send goods back to the supplier and take the money back.
   *
   * Stock is removed at the PO's unit cost, which is the same cost it was
   * received at — returning at cost leaves the product's weighted average
   * untouched, so no re-costing is needed here.
   */
  async create(userId: string, dto: CreateReturnDto, mayTakeCash = true) {
    const done = await this.prisma.$transaction((tx) => this.createIn(tx, userId, dto, mayTakeCash), { timeout: 20_000 });
    if (done.log) await this.audit.log(userId, 'RETURN', 'PurchaseOrder', dto.purchaseOrderId, done.log);
    return this.findOne(done.returnId);
  }

  /** Check and save together: another return on this purchase order waits until this one is saved. */
  private async createIn(tx: Prisma.TransactionClient, userId: string, dto: CreateReturnDto, mayTakeCash: boolean) {
    await tx.purchaseOrder.updateMany({ where: { id: dto.purchaseOrderId }, data: { total: { increment: 0 } } });
    if (dto.requestId) {
      const existing = await tx.supplierReturn.findUnique({ where: { id: dto.requestId } });
      if (existing) {
        const recorded = (existing.items as unknown as ReturnLine[]) ?? [];
        if (existing.purchaseOrderId !== dto.purchaseOrderId || sentBack(recorded) !== sentBack(dto.items)) {
          throw new ConflictException('A different return was already recorded by this request. Check the supplier returns list.');
        }
        return { returnId: existing.id, log: null };
      }
    }

    const po = await tx.purchaseOrder.findUnique({
      relationLoadStrategy: 'join',
      where: { id: dto.purchaseOrderId },
      include: { items: { include: { product: { select: { name: true, trackSerials: true, isService: true } } } } },
    });
    if (!po) throw new NotFoundException('Purchase order not found');
    if (po.status === 'CANCELLED') throw new BadRequestException('Cannot return against a cancelled purchase order');
    if (!dto.items?.length) throw new BadRequestException('Nothing to return');

    // Money comes back by default only when the order was paid in full.
    const owed = round2(Number(po.total) - Number(po.returnedAmount ?? 0) - Number(po.paidAmount));
    const method = dto.refundMethod ?? (owed > 0.01 ? 'CREDIT_NOTE' : 'CASH');

    // Units from this PO still sitting in stock, so a serial-tracked line can be
    // held to naming them. A line that takes quantity out without taking the
    // matching units out leaves the serial container holding hardware that has
    // already gone back to the supplier — drift someone else has to find and
    // clear by hand later.
    const stillInStock = await tx.productUnit.groupBy({
      by: ['productId'],
      where: { purchaseOrderId: po.id, status: 'IN_STOCK' },
      _count: { _all: true },
    });
    const inStockByProduct = new Map(stillInStock.map((u) => [u.productId, u._count._all]));

    // ---- Validate every line before touching anything ----
    const seen = new Set<string>();
    const lines = dto.items.map((line) => {
      if (seen.has(line.productId)) throw new BadRequestException('Each product may only appear once on a return');
      seen.add(line.productId);

      const item = po.items.find((i) => i.productId === line.productId);
      if (!item) throw new BadRequestException(`Product #${line.productId} is not on purchase order ${po.number}`);
      if (line.quantity <= 0) throw new BadRequestException(`Return quantity for "${item.product.name}" must be positive`);

      const returnable = item.receivedQty - item.returnedQty;
      if (line.quantity > returnable) {
        throw new BadRequestException(
          `Cannot return ${line.quantity} of "${item.product.name}": only ${returnable} left ` +
            `(received ${item.receivedQty}, already returned ${item.returnedQty})`,
        );
      }

      const serials = line.serialNumbers ?? [];
      if (serials.length > line.quantity) {
        throw new BadRequestException(
          `"${item.product.name}": ${serials.length} serials selected for ${line.quantity} units`,
        );
      }
      if (item.product.trackSerials && !item.product.isService) {
        // Every unit this line removes that still exists has to be named. Only
        // the remainder may go unnamed — quantity received before serials were
        // captured, or left behind by an earlier correction, which has no
        // serial to give and would otherwise make the return unfileable.
        const mustName = Math.min(line.quantity, inStockByProduct.get(line.productId) ?? 0);
        if (serials.length < mustName) {
          throw new BadRequestException(
            `"${item.product.name}": select ${mustName} serial number${mustName === 1 ? '' : 's'} to return — ` +
              `that many units from ${po.number} are still in stock`,
          );
        }
      }

      const unitCost = line.unitCost ?? Number(item.unitCost);
      if (unitCost < 0) throw new BadRequestException('Unit cost cannot be negative');
      if (unitCost > Number(item.unitCost) + 0.001) {
        throw new BadRequestException(
          `"${item.product.name}" cannot be returned for more than the ${Number(item.unitCost).toFixed(2)} paid for each`,
        );
      }

      return { line, item, serials, unitCost, lineTotal: round2(line.quantity * unitCost) };
    });

    const totalAmount = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
    // Only refund cash we actually paid — a supplier can't hand back more than
    // it received, and the rest is simply an unpaid balance that disappears.
    const cashRefund = method === 'CREDIT_NOTE' ? 0 : Math.min(totalAmount, round2(Number(po.paidAmount)));

    if (cashRefund > 0 && !mayTakeCash) throw new ForbiddenException('Your role does not allow this (finance.write)');

    const number = await this.numbering.next('SUPPLIER_RETURN', tx);
    const paymentNumber = cashRefund > 0 ? await this.numbering.next('PAYMENT', tx) : null;

    // Created first so the stock movements can point at a real return id.
    const ret = await tx.supplierReturn.create({
      data: {
        id: dto.requestId,
        number,
        supplierId: po.supplierId,
        purchaseOrderId: po.id,
        warehouseId: po.warehouseId,
        status: method === 'CREDIT_NOTE' ? 'CREDITED' : 'SENT',
        refundMethod: method,
        totalAmount,
        creditNoteRef: dto.creditNoteRef,
        notes: dto.notes,
        createdById: userId,
        items: lines.map(({ line, serials, unitCost, lineTotal }) => ({
          productId: line.productId,
          quantity: line.quantity,
          unitCost,
          lineTotal,
          serialNumbers: serials.length ? serials : undefined,
          reason: line.reason,
        })) as unknown as Prisma.InputJsonValue,
      },
    });

    for (const { line, item, serials } of lines) {
      // Services were never stocked, so there is nothing to take out.
      if (!item.product.isService) {
        await this.stock.adjustStock(tx, {
          productId: line.productId,
          warehouseId: po.warehouseId,
          delta: -line.quantity,
          type: 'RETURN_OUT',
          userId,
          reason: `Returned to supplier on ${number} (${po.number})`,
          refType: 'SupplierReturn',
          refId: ret.id,
        });
      }

      if (serials.length) {
        // Only units still sitting in stock from this PO can go back — a unit
        // already sold or returned once must not be shipped out twice.
        const eligible = await tx.productUnit.findMany({
          where: { serialNumber: { in: serials }, productId: line.productId, purchaseOrderId: po.id, status: 'IN_STOCK' },
          select: { serialNumber: true },
        });
        if (eligible.length !== serials.length) {
          const ok = new Set(eligible.map((u) => u.serialNumber));
          throw new BadRequestException(
            `These serials are not in stock on ${po.number} and cannot be returned: ` +
              serials.filter((s) => !ok.has(s)).join(', '),
          );
        }
        await tx.productUnit.updateMany({
          where: { serialNumber: { in: serials } },
          data: { status: 'RETURNED_TO_SUPPLIER', warehouseId: null },
        });
      }

      await tx.purchaseOrderItem.update({
        where: { id: item.id },
        data: { returnedQty: { increment: line.quantity } },
      });
    }

    if (paymentNumber && cashRefund > 0) {
      // Money coming back in, so INCOMING — it shows on the Payments page
      // next to the outgoing payment it reverses.
      await tx.payment.create({
        data: {
          number: paymentNumber,
          direction: 'INCOMING',
          purchaseOrderId: po.id,
          supplierId: po.supplierId,
          method: method as any,
          amount: cashRefund,
          currency: po.currency,
          exchangeRate: po.exchangeRate,
          paymentDate: dto.refundDate ? new Date(dto.refundDate) : new Date(),
          reference: dto.creditNoteRef,
          notes: refundNote(number, po.number),
          createdById: userId,
        },
      });
    }

    await tx.purchaseOrder.update({
      where: { id: po.id },
      data: {
        returnedAmount: { increment: totalAmount },
        // Cash back reduces what we have paid; the credit-note case leaves
        // paidAmount alone and shrinks the bill instead.
        ...(cashRefund > 0 ? { paidAmount: { decrement: cashRefund } } : {}),
      },
    });

    return { returnId: ret.id, log: { number, purchaseOrder: po.number, totalAmount, cashRefund, method } };
  }

  /** Move a return along its lifecycle (SENT -> CREDITED/REPLACED/CLOSED). */
  async setStatus(userId: string, id: string, data: { status: string; creditNoteRef?: string; notes?: string }) {
    const existing = await this.prisma.supplierReturn.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Supplier return not found');
    // Checked in the write itself, so a cancel running at the same time cannot be written over.
    const changed = await this.prisma.supplierReturn.updateMany({
      where: { id, deletedAt: null },
      data: { status: data.status as any, creditNoteRef: data.creditNoteRef, notes: data.notes },
    });
    if (!changed.count) throw new BadRequestException('This return has been cancelled or deleted');
    const ret = (await this.prisma.supplierReturn.findUnique({ where: { id } }))!;
    await this.audit.log(userId, 'STATUS_CHANGE', 'SupplierReturn', id, { number: ret.number, status: data.status });
    return ret;
  }

  /**
   * Undo a return made from a purchase order: the goods come back into stock, the order is owed again, and
   * money the supplier handed back is taken off the books. Everything or nothing.
   */
  async cancel(userId: string, id: string, reason?: string, mayTakeCash = true) {
    const log = await this.prisma.$transaction((tx) => this.cancelIn(tx, userId, id, reason, mayTakeCash), {
      timeout: 20_000,
    });
    await this.audit.log(userId, 'CANCEL', 'SupplierReturn', id, log);
    return this.findOne(id);
  }

  private async cancelIn(tx: Prisma.TransactionClient, userId: string, id: string, reason: string | undefined, mayTakeCash: boolean) {
    const found = await tx.supplierReturn.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('Supplier return not found');
    if (!found.purchaseOrderId) {
      throw new BadRequestException('This return was typed in by hand, so delete it instead');
    }
    // The same lock creating a return takes, then read again: another request may have got there first.
    await tx.purchaseOrder.updateMany({ where: { id: found.purchaseOrderId }, data: { total: { increment: 0 } } });
    const ret = (await tx.supplierReturn.findUnique({ where: { id } }))!;
    if (ret.deletedAt) throw new BadRequestException('This return has been cancelled or deleted');
    if (ret.status === 'REPLACED' || ret.status === 'CLOSED') {
      throw new BadRequestException('A replaced or closed return cannot be cancelled. Change its status first.');
    }
    const po = (await tx.purchaseOrder.findUnique({ where: { id: ret.purchaseOrderId! }, include: { items: true } }))!;
    const lines = (ret.items as unknown as ReturnLine[]) ?? [];

    const payment = await tx.payment.findFirst({
      where: { purchaseOrderId: po.id, direction: 'INCOMING', notes: refundNote(ret.number, po.number), deletedAt: null },
    });
    if (payment && !mayTakeCash) throw new ForbiddenException('Your role does not allow this (finance.write)');

    const why = `${ret.notes ?? ''}\n${CANCELLED_MARK}${reason ?? ''}`.trim();
    await tx.supplierReturn.update({ where: { id }, data: { deletedAt: new Date(), notes: why } });

    // Exactly what left stock goes back, into the warehouse it left from.
    const movements = await tx.stockMovement.findMany({ where: { refType: 'SupplierReturn', refId: id, type: 'RETURN_OUT' } });
    for (const m of movements) {
      await this.stock.adjustStock(tx, {
        productId: m.productId,
        warehouseId: m.warehouseId,
        delta: Number(m.quantity),
        type: 'RETURN_IN',
        userId,
        reason: `Cancelled return ${ret.number} (${po.number})`,
        refType: 'SupplierReturn',
        refId: id,
      });
    }

    const serials = lines.flatMap((l) => l.serialNumbers ?? []);
    if (serials.length) {
      // A unit received again and sent back by a later return belongs to that one now.
      const later = await tx.supplierReturn.findMany({
        where: { purchaseOrderId: po.id, deletedAt: null, createdAt: { gt: ret.createdAt } },
        select: { items: true },
      });
      const takenSince = new Set(later.flatMap((r) => (r.items as unknown as ReturnLine[]).flatMap((l) => l.serialNumbers ?? [])));
      const restored = await tx.productUnit.updateMany({
        where: {
          serialNumber: { in: serials.filter((s) => !takenSince.has(s)) },
          purchaseOrderId: po.id,
          status: 'RETURNED_TO_SUPPLIER',
        },
        data: { status: 'IN_STOCK', warehouseId: ret.warehouseId ?? po.warehouseId },
      });
      if (restored.count !== serials.length) {
        throw new BadRequestException('Some serial numbers on this return have changed since, so it cannot be cancelled');
      }
    }

    for (const line of lines) {
      const item = po.items.find((i) => i.productId === line.productId);
      if (!item) continue;
      await tx.purchaseOrderItem.update({ where: { id: item.id }, data: { returnedQty: { decrement: line.quantity } } });
    }

    // A refund already deleted on the Payments page was reversed then, so only a live one is reversed here.
    let cashReversed = 0;
    if (payment) {
      const removed = await tx.payment.updateMany({ where: { id: payment.id, deletedAt: null }, data: { deletedAt: new Date() } });
      if (removed.count) cashReversed = Number(payment.amount);
    }

    await tx.purchaseOrder.update({
      where: { id: po.id },
      data: {
        returnedAmount: { decrement: Number(ret.totalAmount) },
        ...(cashReversed ? { paidAmount: { increment: cashReversed } } : {}),
      },
    });

    return { number: ret.number, purchaseOrder: po.number, totalAmount: Number(ret.totalAmount), cashReversed, reason };
  }

  /**
   * Deleting only takes a return off the list. One made from a purchase order
   * has moved stock and money, so it stays. One typed in by hand moved neither.
   */
  async remove(userId: string, id: string) {
    const ret = await this.prisma.supplierReturn.findUnique({ where: { id } });
    if (!ret) throw new NotFoundException('Supplier return not found');
    if (ret.purchaseOrderId) {
      throw new BadRequestException(
        'This return took goods out of stock and changed the purchase order, so it cannot be deleted',
      );
    }
    await this.prisma.supplierReturn.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    await this.audit.log(userId, 'DELETE', 'SupplierReturn', id, { number: ret.number });
    return { success: true };
  }

  async restore(userId: string, id: string) {
    const ret = await this.prisma.supplierReturn.findUnique({ where: { id } });
    if (!ret) throw new NotFoundException('Supplier return not found');
    // Restoring only puts it back on the list, which would leave the goods in stock.
    if (isCancelled(ret)) throw new BadRequestException('A cancelled return cannot be restored. Make the return again.');
    await this.prisma.supplierReturn.update({
      where: { id },
      data: { deletedAt: null },
    });
    await this.audit.log(userId, 'RESTORE', 'SupplierReturn', id, { number: ret.number });
    return { success: true };
  }
}
