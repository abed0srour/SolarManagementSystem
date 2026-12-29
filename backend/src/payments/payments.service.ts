import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { InvoicesService } from '../invoices/invoices.service';
import { dateWhere } from '../common/date-range';
import { round2 } from '../common/calc';
import { assertSameRequest, recordOnce } from '../common/repeat-payment';

@Injectable()
export class PaymentsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    private invoices: InvoicesService,
  ) {}

  findAll(query: {
    direction?: string;
    clientId?: string;
    supplierId?: string;
    invoiceId?: string;
    purchaseOrderId?: string;
    salesOrderId?: string;
    search?: string;
    from?: string;
    to?: string;
    page?: number;
    pageSize?: number;
  }) {
    const where: Prisma.PaymentWhereInput = { deletedAt: null };
    if (query.direction) where.direction = query.direction as any;
    // When the money moved, not when the row was written: a payment recorded
    // on Monday for cash taken on Friday belongs to Friday.
    Object.assign(where, dateWhere('paymentDate', query.from, query.to));
    if (query.clientId) where.clientId = query.clientId;
    if (query.supplierId) where.supplierId = query.supplierId;
    if (query.invoiceId) where.invoiceId = query.invoiceId;
    if (query.purchaseOrderId) where.purchaseOrderId = query.purchaseOrderId;
    // A sales order has no direct FK on Payment — it settles through the order's invoice.
    if (query.salesOrderId) where.invoice = { salesOrderId: query.salesOrderId };
    if (query.search) {
      where.OR = [
        { number: { contains: query.search, mode: 'insensitive' } },
        { reference: { contains: query.search, mode: 'insensitive' } },
        { client: { name: { contains: query.search, mode: 'insensitive' } } },
        { supplier: { name: { contains: query.search, mode: 'insensitive' } } },
        // Staff look a receipt up by the document the customer quotes at the
        // counter, which is the order or invoice number, not the payment number.
        { invoice: { number: { contains: query.search, mode: 'insensitive' } } },
        { invoice: { salesOrder: { number: { contains: query.search, mode: 'insensitive' } } } },
        { purchaseOrder: { number: { contains: query.search, mode: 'insensitive' } } },
      ];
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const totalPromise = this.prisma.payment.count({ where });
    return this.prisma.payment
      .findMany({ relationLoadStrategy: 'join',
        where,
        include: {
          invoice: { select: { number: true, salesOrder: { select: { id: true, number: true } } } },
          purchaseOrder: { select: { id: true, number: true } },
          client: { select: { name: true, phone: true } },
          supplier: { select: { name: true, phone: true } },
          createdBy: { select: { name: true } },
        },
        orderBy: { paymentDate: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      })
      .then(async (items) => ({ items, total: await totalPromise, page, pageSize }));
  }

  async findOne(id: string) {
    const p = await this.prisma.payment.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        invoice: { include: { client: true, supplier: true } },
        client: true,
        supplier: true,
        schedule: true,
        createdBy: { select: { name: true } },
      },
    });
    if (!p) throw new NotFoundException('Payment not found');
    return p;
  }

  /**
   * What is still owed on a purchase order: the bill less what went back to
   * the supplier, less what has been paid.
   *
   * Duplicated from PurchaseOrdersService rather than injected, because that
   * service already reaches into this one to record the payments it takes and
   * the two would become a cycle. Three lines of arithmetic is the cheaper
   * price.
   */
  private poRemaining(po: { total: any; paidAmount: any; returnedAmount: any }) {
    return Math.max(0, round2(Number(po.total) - Number(po.returnedAmount ?? 0) - Number(po.paidAmount)));
  }

  /**
   * A payment must fit the invoice. Money in settles a sale and money out
   * settles a purchase; the other direction gives back, so it is limited to
   * what has been paid.
   */
  private assertFits(invoice: { type: string; total: any; paidAmount: any; exchangeRate?: any }, dto: any) {
    const value = round2((Number(dto.amount) * Number(dto.exchangeRate ?? 1)) / Number(invoice.exchangeRate || 1));
    const settles = dto.direction === (invoice.type === 'PURCHASE' ? 'OUTGOING' : 'INCOMING');
    const limit = round2(settles ? Number(invoice.total) - Number(invoice.paidAmount) : Number(invoice.paidAmount));
    if (value > limit + 0.01)
      throw new BadRequestException(
        settles
          ? `Payment exceeds remaining balance (${limit.toFixed(2)})`
          : `Cannot give back more than has been paid (${limit.toFixed(2)})`,
      );
  }

  async create(userId: string, dto: any) {
    return recordOnce(
      () => this.repeatOf(dto),
      async () => {
        const payment = await this.prisma.$transaction((tx) => this.createIn(tx, userId, { ...dto, id: dto.requestId }));
        await this.logCreated(userId, payment);
        return this.findOne(payment.id);
      },
    );
  }

  /** The payment this request already made, if it is a retry. */
  private async repeatOf(dto: any) {
    if (!dto.requestId) return null;
    const p = await this.prisma.payment.findUnique({ where: { id: dto.requestId } });
    if (!p) return null;
    const same =
      p.direction === dto.direction &&
      p.method === dto.method &&
      (p.invoiceId ?? undefined) === (dto.invoiceId || undefined) &&
      (['clientId', 'supplierId', 'purchaseOrderId'] as const).every((k) => !dto[k] || p[k] === dto[k]);
    assertSameRequest([p], dto.amount, same);
    return this.findOne(p.id);
  }

  /** The audit entry for a payment; written once its transaction has committed. */
  logCreated(userId: string, p: { id: string; number: string; amount: any; direction: string }) {
    return this.audit.log(userId, 'CREATE', 'Payment', p.id, { number: p.number, amount: Number(p.amount), direction: p.direction });
  }

  /** Record a payment as part of the caller's transaction. Every query goes through `tx`. */
  async createIn(tx: Prisma.TransactionClient, userId: string, dto: any) {
    if (dto.amount <= 0) throw new BadRequestException('Amount must be positive');

    /*
     * A payment against a purchase order.
     *
     * The link used to be dropped on the floor here: `findAll` has always been
     * able to filter by `purchaseOrderId`, but `create` never wrote one and
     * never moved the order's `paidAmount`. So a supplier payment recorded
     * from the Payments page settled nothing — the order stayed unpaid, and
     * the supplier kept showing a balance they had already cleared. That is
     * the bug behind "fully paid supplier still shows money owed".
     */
    let purchaseOrder = null as any;
    if (dto.purchaseOrderId) {
      purchaseOrder = await tx.purchaseOrder.findUnique({ where: { id: dto.purchaseOrderId } });
      if (!purchaseOrder) throw new NotFoundException('Purchase order not found');
      if (purchaseOrder.status === 'CANCELLED') throw new BadRequestException('Cannot pay a cancelled purchase order');
      if (dto.direction === 'OUTGOING') {
        const remaining = this.poRemaining(purchaseOrder);
        if (dto.amount > remaining + 0.01)
          throw new BadRequestException(`Payment exceeds remaining balance (${remaining.toFixed(2)})`);
      }
    }

    let invoice = null as any;
    if (dto.invoiceId) {
      invoice = await tx.invoice.findUnique({ where: { id: dto.invoiceId } });
      if (!invoice) throw new NotFoundException('Invoice not found');
      if (invoice.status === 'CANCELLED') throw new BadRequestException('Invoice is cancelled');
      if (invoice.deletedAt) throw new BadRequestException('Invoice is deleted');
      // The money belongs to whoever the invoice is for, not whoever was picked beside it.
      if (dto.clientId && invoice.clientId && dto.clientId !== invoice.clientId)
        throw new BadRequestException('This invoice belongs to a different client');
      if (dto.supplierId && invoice.supplierId && dto.supplierId !== invoice.supplierId)
        throw new BadRequestException('This invoice belongs to a different supplier');
      this.assertFits(invoice, dto);
    }

    // Paying with store credit reduces the client's credit balance
    if (dto.method === 'STORE_CREDIT') {
      if (dto.direction !== 'INCOMING') throw new BadRequestException('Store credit can only be used to receive a payment');
      // With an invoice, only its own client's credit will do.
      const clientId = invoice ? invoice.clientId : dto.clientId;
      if (!clientId) throw new BadRequestException('Store credit payments need a client');
      const client = await tx.client.findUnique({ where: { id: clientId } });
      if (!client || Number(client.storeCredit) < dto.amount)
        throw new BadRequestException('Insufficient store credit');
    }

    /*
     * The checks above give an early answer but two payments can both pass
     * them. These repeat them with the row locked: writing to it (by nothing)
     * makes a second payment wait, then read what the first one left.
     */
    if (invoice) {
      const locked = await tx.invoice.updateMany({
        where: { id: invoice.id, deletedAt: null, status: { not: 'CANCELLED' } },
        data: { paidAmount: { increment: 0 } },
      });
      if (!locked.count) throw new BadRequestException('Invoice is cancelled or deleted');
      this.assertFits((await tx.invoice.findUnique({ where: { id: invoice.id } }))!, dto);
    }
    if (purchaseOrder && dto.direction === 'OUTGOING') {
      const locked = await tx.purchaseOrder.updateMany({
        where: { id: purchaseOrder.id, status: { not: 'CANCELLED' } },
        data: { paidAmount: { increment: 0 } },
      });
      if (!locked.count) throw new BadRequestException('Cannot pay a cancelled purchase order');
      const remaining = this.poRemaining((await tx.purchaseOrder.findUnique({ where: { id: purchaseOrder.id } }))!);
      if (dto.amount > remaining + 0.01)
        throw new BadRequestException(`Payment exceeds remaining balance (${remaining.toFixed(2)})`);
    }

    const number = await this.numbering.next('PAYMENT', tx);
    const p = await tx.payment.create({
      data: {
        // Set by this service only; the request body cannot carry it.
        ...(dto.id ? { id: dto.id } : {}),
        number,
        direction: dto.direction,
        invoiceId: dto.invoiceId,
        clientId: dto.clientId ?? invoice?.clientId,
        // The order's own supplier wins over one passed in: a payment filed
        // against order X but attributed to supplier Y is how a balance
        // ends up owed by the wrong account.
        supplierId: purchaseOrder?.supplierId ?? dto.supplierId ?? invoice?.supplierId,
        purchaseOrderId: purchaseOrder?.id ?? invoice?.purchaseOrderId ?? undefined,
        scheduleId: dto.scheduleId,
        method: dto.method,
        amount: dto.amount,
        currency: dto.currency ?? 'USD',
        exchangeRate: dto.exchangeRate ?? 1,
        paymentDate: dto.paymentDate ? new Date(dto.paymentDate) : new Date(),
        reference: dto.reference,
        notes: dto.notes,
        createdById: userId,
      },
    });

    if (dto.method === 'STORE_CREDIT') {
      // Taken only if it is still there, so the balance cannot go below zero.
      const taken = await tx.client.updateMany({
        where: { id: p.clientId!, storeCredit: { gte: dto.amount } },
        data: { storeCredit: { decrement: dto.amount } },
      });
      if (!taken.count) throw new BadRequestException('Insufficient store credit');
    }

    /*
     * Keep the order's own figure in step with the payment just written.
     * OUTGOING is money to the supplier; INCOMING against a purchase order
     * is money coming back from one, which reduces what we have paid rather
     * than what we owe — the same convention the returns flow uses.
     */
    if (p.purchaseOrderId) {
      await tx.purchaseOrder.update({
        where: { id: p.purchaseOrderId },
        data:
          p.direction === 'OUTGOING'
            ? { paidAmount: { increment: dto.amount } }
            : { paidAmount: { decrement: dto.amount } },
      });
    }

    if (dto.invoiceId) {
      await this.invoices.refreshPaymentStatus(tx, dto.invoiceId);
      // Mark schedule installments as paid in order
      const schedules = await tx.paymentSchedule.findMany({
        where: { invoiceId: dto.invoiceId },
        orderBy: { installmentNo: 'asc' },
      });
      if (schedules.length) {
        const inv = await tx.invoice.findUnique({ where: { id: dto.invoiceId } });
        let paid = Number(inv!.paidAmount);
        for (const s of schedules) {
          if (s.status === 'PAID') {
            paid -= Number(s.amount);
            continue;
          }
          if (paid >= Number(s.amount) - 0.01) {
            await tx.paymentSchedule.update({ where: { id: s.id }, data: { status: 'PAID', paidAt: new Date() } });
            paid -= Number(s.amount);
          }
        }
      }
    }
    return p;
  }

  async remove(userId: string, id: string) {
    const p = await this.prisma.payment.findUnique({ where: { id } });
    if (!p) throw new NotFoundException('Payment not found');
    await this.prisma.$transaction(async (tx) => {
      // Only a live payment can be deleted, or its effects would be reversed twice.
      const removed = await tx.payment.updateMany({ where: { id, deletedAt: null }, data: { deletedAt: new Date() } });
      if (!removed.count) throw new BadRequestException('Payment is already deleted');
      if (p.method === 'STORE_CREDIT' && p.clientId) {
        await tx.client.update({ where: { id: p.clientId }, data: { storeCredit: { increment: Number(p.amount) } } });
      }
      // Undo what `create` did to the order, or deleting a payment would leave
      // the order reading as paid for money that is no longer recorded.
      if (p.purchaseOrderId) {
        await tx.purchaseOrder.update({
          where: { id: p.purchaseOrderId },
          data:
            p.direction === 'OUTGOING'
              ? { paidAmount: { decrement: Number(p.amount) } }
              : { paidAmount: { increment: Number(p.amount) } },
        });
      }
      if (p.invoiceId) {
        await this.invoices.refreshPaymentStatus(tx, p.invoiceId);
        await tx.paymentSchedule.updateMany({
          where: { invoiceId: p.invoiceId, status: 'PAID' },
          data: { status: 'PENDING', paidAt: null },
        });
      }
    });
    await this.audit.log(userId, 'DELETE', 'Payment', id, { number: p.number, amount: p.amount });
    return { success: true };
  }

  /** Upcoming and overdue installments for the payments dashboard. */
  async dueSchedules() {
    const now = new Date();
    const in14days = new Date(now.getTime() + 14 * 24 * 3600 * 1000);
    const schedules = await this.prisma.paymentSchedule.findMany({ relationLoadStrategy: 'join',
      where: { status: { not: 'PAID' }, dueDate: { lte: in14days }, invoice: { deletedAt: null } },
      include: { invoice: { include: { client: { select: { name: true } } } } },
      orderBy: { dueDate: 'asc' },
    });
    return schedules.map((s) => ({ ...s, isOverdue: s.dueDate < now }));
  }
}
