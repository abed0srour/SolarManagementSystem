import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { isUnused, SafeDeleteResult, UsageReport, usedBy } from '../common/safe-delete';
import { round2 } from '../common/calc';
import { dateRange, dateWhere } from '../common/date-range';
import type { SupplierDto, UpdateSupplierDto } from './suppliers.controller';

/** What a supplier account adds up to. All figures are money, never counts. */
export interface SupplierAccount {
  /** Everything ever ordered from them, at order value. */
  totalPurchased: number;
  /** Goods sent back, whether credited or refunded. */
  totalReturned: number;
  /** What they are owed in total: purchased less returned. */
  totalBilled: number;
  /** Cash out less cash back — the net that has actually changed hands. */
  totalPaid: number;
  /** Still owed to them. Never negative; an overpayment shows as credit. */
  outstandingPayable: number;
  /** Paid beyond the bill — usually a credit note against a settled order. */
  supplierCredit: number;
  /** True when nothing is owed either way. */
  settled: boolean;
}

/**
 * Work a supplier's orders and loose payments into the figures the screens
 * show — two numbers, deliberately, rather than one.
 *
 * What is owed is summed per order and clamped per order, never netted across
 * them. That rule is older than this function and was arrived at the hard
 * way: netting first and clamping once at the end let an order that had been
 * overpaid quietly cancel a genuine balance owed on a different order, so the
 * supplier total stopped agreeing with the Purchase Orders list and no screen
 * said why. The list is the thing people reconcile against, so the headline
 * has to match it.
 *
 * But clamping alone threw the overpayment away, which is how 700 sat
 * invisible on one of Ofoq's orders for weeks. So the money the clamp
 * discards is not discarded — it comes back as `supplierCredit`, its own
 * labelled figure. Nothing is netted and nothing is hidden; the two numbers
 * are reported side by side and the reader decides what to do about it.
 *
 * `onAccountPaid` and `standaloneReturned` are the amounts with no order
 * behind them at all — a deposit, a lump settlement, a return recorded
 * straight against the supplier. They have no per-order remainder to reduce,
 * so they come off the total, and anything left over is credit.
 *
 * Pure and exported so all of this can be tested without a database.
 */
export function settleSupplierAccount(
  orders: { total: any; returnedAmount?: any; paidAmount: any }[],
  unapplied: { onAccountPaid?: number; standaloneReturned?: number } = {},
): SupplierAccount {
  const onAccountPaid = round2(unapplied.onAccountPaid ?? 0);
  const standaloneReturned = round2(unapplied.standaloneReturned ?? 0);

  let totalPurchased = 0;
  let totalReturned = standaloneReturned;
  let totalPaid = onAccountPaid;
  let clampedPayable = 0;
  let orderCredit = 0;

  for (const po of orders) {
    const total = Number(po.total);
    const returned = Number(po.returnedAmount ?? 0);
    const paid = Number(po.paidAmount);
    const billed = total - returned;

    totalPurchased += total;
    totalReturned += returned;
    totalPaid += paid;
    clampedPayable += Math.max(0, billed - paid);
    orderCredit += Math.max(0, paid - billed);
  }

  // Money with no order behind it reduces what is owed overall, since there is
  // no single order's remainder for it to come off.
  const offset = onAccountPaid + standaloneReturned;
  const rawPayable = Math.max(0, clampedPayable - offset);
  const rawCredit = orderCredit + Math.max(0, offset - clampedPayable);

  /*
   * Anything under a cent is nothing.
   *
   * Decided before rounding and then reported as a true zero, which is not
   * the same as rounding first: `round2` takes a half-cent remainder *up* to
   * a full cent, so a supplier paid to the last cent came out owing 0.01 and
   * reading as unsettled. A balance nobody can ever clear is worse than no
   * balance at all — and "you owe half a cent" was never worth saying.
   */
  const toCents = (n: number) => (n < 0.01 ? 0 : round2(n));
  const payable = toCents(rawPayable);

  return {
    totalPurchased: round2(totalPurchased),
    totalReturned: round2(totalReturned),
    totalBilled: round2(totalPurchased - totalReturned),
    totalPaid: round2(totalPaid),
    outstandingPayable: payable,
    supplierCredit: toCents(rawCredit),
    // Owing nothing is settled, whatever credit sits alongside it: credit is
    // money the supplier holds for us, not a debt in either direction.
    settled: payable === 0,
  };
}

const EMPTY_ACCOUNT: SupplierAccount = {
  totalPurchased: 0,
  totalReturned: 0,
  totalBilled: 0,
  totalPaid: 0,
  outstandingPayable: 0,
  supplierCredit: 0,
  settled: true,
};

/**
 * What a supplier account is made of: the live orders, and the money and returns
 * recorded against no order. For every supplier unless some are named.
 */
export async function supplierLedger(prisma: PrismaService, ids?: string[]) {
  const only = ids ? { supplierId: { in: ids } } : {};
    const [orders, loosePayments, standaloneReturns] = await Promise.all([
      // Per order, not summed in SQL: what is owed is clamped order by order
      // (see settleSupplierAccount), and no aggregate can express that.
      prisma.purchaseOrder.findMany({
        where: { ...only, status: { not: 'CANCELLED' }, deletedAt: null },
        select: { id: true, number: true, createdAt: true, supplierId: true, total: true, returnedAmount: true, paidAmount: true },
      }),
      /*
       * Payments with no order behind them.
       *
       * This is the half the old figure could not see. A deposit, or one
       * transfer settling three orders at once, is recorded against the
       * supplier alone — it moves no order's `paidAmount`, so anything
       * derived from those columns counts it as never having happened, and
       * the supplier keeps showing a balance that was paid weeks ago.
       *
       * Payments that *are* attached to an order are deliberately not summed
       * here: that order's `paidAmount` already holds them (both the order's
       * own pay flow and `PaymentsService` keep the two in step), and adding
       * them again would halve every supplier's balance.
       */
      prisma.payment.groupBy({
        by: ['supplierId', 'direction'],
        where: { ...only, purchaseOrderId: null, deletedAt: null },
        _sum: { amount: true },
      }),
      // Returns recorded straight against a supplier rather than an order.
      // An order-linked return is already in that order's `returnedAmount`;
      // counting it here too would take the goods off the bill twice.
      prisma.supplierReturn.groupBy({
        by: ['supplierId'],
        where: { ...only, purchaseOrderId: null, deletedAt: null },
        _sum: { totalAmount: true },
      }),
    ]);

    const ordersBySupplier = new Map<string, typeof orders>();
    for (const po of orders) {
      const list = ordersBySupplier.get(po.supplierId) ?? [];
      list.push(po);
      ordersBySupplier.set(po.supplierId, list);
    }

    const onAccount = new Map<string, number>();
    for (const row of loosePayments) {
      if (!row.supplierId) continue;
      // OUTGOING is money to the supplier; INCOMING from one is a refund
      // coming back, which reduces what we have paid them.
      const signed = (row.direction === 'OUTGOING' ? 1 : -1) * Number(row._sum.amount ?? 0);
      onAccount.set(row.supplierId, (onAccount.get(row.supplierId) ?? 0) + signed);
    }

    const standalone = new Map(standaloneReturns.map((r) => [r.supplierId, Number(r._sum.totalAmount ?? 0)]));

  return { ordersBySupplier, onAccount, standalone };
}

/**
 * The orders still to be paid. Their balances add up to what the supplier page
 * shows as owed: money with no order behind it comes off the oldest first.
 */
export function openOrderBalances<T extends { total: any; returnedAmount?: any; paidAmount: any; createdAt: Date }>(
  orders: T[],
  unapplied: number,
): { order: T; balance: number }[] {
  let left = unapplied;
  const open: { order: T; balance: number }[] = [];
  for (const order of [...orders].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const due = Math.max(0, Number(order.total) - Number(order.returnedAmount ?? 0) - Number(order.paidAmount));
    const offset = Math.min(due, Math.max(0, left));
    left -= offset;
    const balance = round2(due - offset);
    if (balance >= 0.01) open.push({ order, balance });
  }
  return open;
}

@Injectable()
export class SuppliersService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
  ) {}

  async findAll(query: { search?: string; sortBy?: string; sortDir?: string; page?: number; pageSize?: number; archived?: string }) {
    // `archived=true` shows the archive instead of the active list — the
    // same query, with the soft-delete filter inverted.
    const where: Prisma.SupplierWhereInput = query.archived === 'true' ? { deletedAt: { not: null } } : { deletedAt: null };
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
        { contactName: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const [items, total] = await Promise.all([
      this.prisma.supplier.findMany({
        where,
        orderBy: {
          [['name', 'createdAt', 'leadTimeDays'].includes(query.sortBy ?? '') ? query.sortBy! : 'name']:
            query.sortDir === 'desc' ? 'desc' : 'asc',
        },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.supplier.count({ where }),
    ]);

    const accounts = await this.accountsFor(items.map((s) => s.id));
    return {
      items: items.map((s) => ({ ...s, ...(accounts.get(s.id) ?? EMPTY_ACCOUNT) })),
      total,
      page,
      pageSize,
    };
  }

  /**
   * What each of these suppliers is owed, as one account rather than a pile
   * of unrelated orders.
   *
   * This used to sum each purchase order's own remaining balance, clamped at
   * zero, on the reasoning that a return which overpaid one order should not
   * quietly cancel a genuine balance on another. That reasoning was wrong in
   * the direction that matters: a credit note *is* money the supplier holds
   * for us, and refusing to net it off meant a supplier who had been paid
   * everything they were owed still showed a balance nobody could clear. The
   * per-order figures are still available on each order — this is the account,
   * and an account nets.
   *
   * `paid` is summed from the payments themselves rather than from each
   * order's `paidAmount` column, which is the second half of the same bug.
   * A payment can be recorded straight against a supplier with no order behind
   * it (a deposit, a lump settlement of several orders), and that payment
   * moves no order's column — so any figure derived from the columns alone
   * cannot see it. The payments are the ledger; the column is a convenience
   * for the order screen, and `PaymentsService` now keeps the two in step.
   */
  private async accountsFor(ids: string[]): Promise<Map<string, SupplierAccount>> {
    if (!ids.length) return new Map();

    const { ordersBySupplier, onAccount, standalone } = await supplierLedger(this.prisma, ids);

    const map = new Map<string, SupplierAccount>();
    for (const id of ids) {
      map.set(
        id,
        settleSupplierAccount(ordersBySupplier.get(id) ?? [], {
          onAccountPaid: onAccount.get(id) ?? 0,
          standaloneReturned: standalone.get(id) ?? 0,
        }),
      );
    }
    return map;
  }

  /**
   * One supplier, in full: the account, every document behind it, and the
   * whole lot again as a single chronological ledger.
   *
   * `from`/`to` scope the *history*, never the account. A balance is a
   * balance — showing "owed: 0" because the only unpaid order happens to fall
   * outside the chosen month would be worse than showing nothing at all. So
   * the headline figures are always the whole relationship, and the period
   * gets its own set of figures beside them, clearly labelled as such.
   */
  async findOne(id: string, query: { from?: string; to?: string } = {}) {
    const period = dateRange(query.from, query.to);
    /*
     * How many rows of each kind come back.
     *
     * A supplier with a thousand payments is a real thing, and sending all of
     * them to render a tab nobody may open is not. The window is deliberate —
     * but it is reported alongside the true count, because a list quietly cut
     * off at 200 looks exactly like a supplier who only ever had 200
     * transactions, and nothing on the screen would say otherwise.
     */
    const WINDOW = 200;

    const supplier = await this.prisma.supplier.findUnique({
      relationLoadStrategy: 'join',
      where: { id },
      include: {
        products: { include: { product: { select: { id: true, sku: true, name: true, costPrice: true } } } },
      },
    });
    if (!supplier) throw new NotFoundException('Supplier not found');

    const [account, purchaseOrders, invoices, payments, returns, totals] = await Promise.all([
      this.accountsFor([id]).then((m) => m.get(id) ?? EMPTY_ACCOUNT),
      this.prisma.purchaseOrder.findMany({
        where: { supplierId: id, ...dateWhere('createdAt', query.from, query.to) },
        include: {
          items: { select: { id: true, quantity: true, receivedQty: true, returnedQty: true } },
          goodsReceipts: { select: { id: true, receivedAt: true, discrepancies: true }, orderBy: { receivedAt: 'desc' } },
        },
        orderBy: { createdAt: 'desc' },
        take: WINDOW,
      }),
      this.prisma.invoice.findMany({
        where: { supplierId: id, type: 'PURCHASE', deletedAt: null, ...dateWhere('issueDate', query.from, query.to) },
        orderBy: { issueDate: 'desc' },
        take: WINDOW,
      }),
      this.prisma.payment.findMany({
        where: { supplierId: id, deletedAt: null, ...dateWhere('paymentDate', query.from, query.to) },
        include: { purchaseOrder: { select: { id: true, number: true } } },
        orderBy: { paymentDate: 'desc' },
        take: WINDOW,
      }),
      this.prisma.supplierReturn.findMany({
        where: { supplierId: id, deletedAt: null, ...dateWhere('createdAt', query.from, query.to) },
        include: { purchaseOrder: { select: { id: true, number: true } } },
        orderBy: { createdAt: 'desc' },
        take: WINDOW,
      }),
      // Counted rather than inferred from the arrays above, which stop at the
      // window and so can only ever say "at least this many".
      this.prisma.$transaction([
        this.prisma.purchaseOrder.count({ where: { supplierId: id, ...dateWhere('createdAt', query.from, query.to) } }),
        this.prisma.invoice.count({ where: { supplierId: id, type: 'PURCHASE', deletedAt: null, ...dateWhere('issueDate', query.from, query.to) } }),
        this.prisma.payment.count({ where: { supplierId: id, deletedAt: null, ...dateWhere('paymentDate', query.from, query.to) } }),
        this.prisma.supplierReturn.count({ where: { supplierId: id, deletedAt: null, ...dateWhere('createdAt', query.from, query.to) } }),
        this.prisma.goodsReceipt.count({ where: { purchaseOrder: { supplierId: id }, ...dateWhere('receivedAt', query.from, query.to) } }),
      ]).then(([purchaseOrders, invoices, payments, supplierReturns, goodsReceipts]) => ({
        purchaseOrders,
        invoices,
        payments,
        supplierReturns,
        goodsReceipts,
        // One activity entry per document, plus one per goods receipt.
        activity: purchaseOrders + invoices + payments + supplierReturns + goodsReceipts,
      })),
    ]);

    /*
     * Each order's own state, spelled out rather than left for the page to
     * re-derive. "Fully paid" is the single most-asked question on this
     * screen and the answer has to be the same one the purchase order screen
     * gives, so the arithmetic lives on the server in both places.
     */
    const orders = purchaseOrders.map((po) => {
      const total = Number(po.total);
      const returned = Number(po.returnedAmount ?? 0);
      const paid = Number(po.paidAmount);
      const billed = round2(total - returned);
      const remaining = Math.max(0, round2(billed - paid));
      const receivedAll = po.items.length > 0 && po.items.every((i) => i.receivedQty >= i.quantity);
      return {
        ...po,
        billedAmount: billed,
        remainingAmount: remaining,
        /*
         * Paid beyond what this order bills.
         *
         * Surfaced rather than clamped away, because the account nets it
         * against other orders and a figure that moves for an invisible
         * reason is worse than the one it replaced. It is usually money
         * genuinely on account with the supplier — one transfer covering
         * this order and part of the next — but it is also what a mistyped
         * amount or an order re-priced after payment looks like, and both
         * of those want finding rather than quietly absorbing.
         */
        overpaidAmount: Math.max(0, round2(paid - billed)),
        paymentStatus: billed <= 0.01 || paid >= billed - 0.01 ? 'PAID' : paid > 0 ? 'PARTIALLY_PAID' : 'UNPAID',
        fullyPaid: remaining < 0.01,
        fullyReceived: receivedAll,
        returnedQty: po.items.reduce((s, i) => s + i.returnedQty, 0),
        receiptCount: po.goodsReceipts.length,
      };
    });

    // Figures for the chosen window, so "what did we buy from them in March"
    // has an answer that is not the lifetime total. Cancelled and archived
    // orders are left out of the money, exactly as the account leaves them
    // out, but they stay in the list above so the history is complete.
    // Added up in the database: the lists above stop at the window.
    const [bought, sentBack, moved] = await Promise.all([
      this.prisma.purchaseOrder.aggregate({
        where: { supplierId: id, status: { not: 'CANCELLED' }, deletedAt: null, ...dateWhere('createdAt', query.from, query.to) },
        _sum: { total: true },
        _count: { _all: true },
      }),
      this.prisma.supplierReturn.aggregate({
        where: { supplierId: id, deletedAt: null, ...dateWhere('createdAt', query.from, query.to) },
        _sum: { totalAmount: true },
        _count: { _all: true },
      }),
      this.prisma.payment.groupBy({
        by: ['direction'],
        where: { supplierId: id, deletedAt: null, ...dateWhere('paymentDate', query.from, query.to) },
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);
    const periodTotals = {
      from: period?.gte?.toISOString() ?? null,
      to: period?.lte?.toISOString() ?? null,
      purchased: round2(Number(bought._sum.total ?? 0)),
      returned: round2(Number(sentBack._sum.totalAmount ?? 0)),
      paid: round2(moved.reduce((s, m) => s + (m.direction === 'OUTGOING' ? 1 : -1) * Number(m._sum.amount ?? 0), 0)),
      orderCount: bought._count._all,
      paymentCount: moved.reduce((s, m) => s + m._count._all, 0),
      returnCount: sentBack._count._all,
    };

    return {
      ...supplier,
      ...account,
      account,
      period: periodTotals,
      purchaseOrders: orders,
      invoices,
      payments,
      supplierReturns: returns,
      activity: this.buildActivity({ orders, invoices, payments, returns }),
      /** True counts behind each list, so the page can say what it is not showing. */
      totals,
    };
  }

  /**
   * Everything that happened with this supplier, newest first, in one list.
   *
   * The tabs answer "show me the returns"; this answers "what happened", which
   * is the question someone actually arrives with — an order raised, goods
   * received, half of it sent back, a credit note, a payment — and which no
   * single tab can answer because the events are spread across four tables
   * with no shared ordering.
   *
   * Deliberately derived on read rather than written to an events table. These
   * rows are the source of truth and already carry their own dates; a parallel
   * log would be one more thing to keep in step, and would be wrong the first
   * time a document was edited outside the code that writes it.
   */
  private buildActivity({ orders, invoices, payments, returns }: {
    orders: any[];
    invoices: any[];
    payments: any[];
    returns: any[];
  }) {
    interface Entry {
      id: string;
      type: string;
      date: Date;
      number: string | null;
      amount: number;
      /** Which way the money moved, or null for events that move none. */
      direction: 'IN' | 'OUT' | null;
      /**
       * A document status, and only ever that — the page renders it as a
       * status chip, which translates from the shared status vocabulary.
       * Anything that is not one of those (how a payment was made, whether a
       * receipt had discrepancies) belongs in `method` or `detail`, or the
       * chip renders a missing translation key.
       */
      status: string | null;
      /** Payment or refund method, from its own vocabulary. */
      method: string | null;
      detail: string | null;
      purchaseOrderId: string | null;
    }

    const entries: Entry[] = [];

    for (const po of orders) {
      entries.push({
        id: `po:${po.id}`,
        type: 'PURCHASE_ORDER',
        date: po.createdAt,
        number: po.number,
        amount: Number(po.total),
        direction: null,
        status: po.status,
        method: null,
        detail: po.deletedAt ? 'ARCHIVED' : null,
        purchaseOrderId: po.id,
      });
      for (const receipt of po.goodsReceipts ?? []) {
        entries.push({
          id: `gr:${receipt.id}`,
          type: 'GOODS_RECEIPT',
          date: receipt.receivedAt,
          number: po.number,
          amount: 0,
          direction: null,
          // A receipt has no status of its own; what is worth saying about
          // one is whether anything failed to add up, which is the detail.
          status: null,
          method: null,
          detail: receipt.discrepancies ?? null,
          purchaseOrderId: po.id,
        });
      }
    }

    for (const inv of invoices) {
      entries.push({
        id: `inv:${inv.id}`,
        type: 'INVOICE',
        date: inv.issueDate,
        number: inv.number,
        amount: Number(inv.total),
        direction: null,
        status: inv.status,
        method: null,
        detail: null,
        purchaseOrderId: inv.purchaseOrderId ?? null,
      });
    }

    for (const p of payments) {
      entries.push({
        id: `pay:${p.id}`,
        type: p.direction === 'OUTGOING' ? 'PAYMENT' : 'REFUND_RECEIVED',
        date: p.paymentDate,
        number: p.number,
        amount: Number(p.amount),
        direction: p.direction === 'OUTGOING' ? 'OUT' : 'IN',
        status: null,
        method: p.method,
        detail: p.reference ?? p.notes ?? null,
        purchaseOrderId: p.purchaseOrderId ?? null,
      });
    }

    for (const r of returns) {
      entries.push({
        id: `ret:${r.id}`,
        type: 'RETURN',
        date: r.createdAt,
        number: r.number,
        amount: Number(r.totalAmount),
        direction: null,
        status: r.status,
        // A credit note and a cash refund settle very differently, and which
        // one it was is the whole explanation for a balance that moved.
        method: r.refundMethod,
        detail: r.creditNoteRef ?? null,
        purchaseOrderId: r.purchaseOrderId ?? null,
      });
    }

    // Sorted here, not sliced: the lists feeding it are already windowed, and
    // cutting again would drop events the tabs still show.
    return entries.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  }

  async create(userId: string, data: SupplierDto) {
    const supplier = await this.prisma.supplier.create({ data });
    await this.audit.log(userId, 'CREATE', 'Supplier', supplier.id, { name: supplier.name });
    return supplier;
  }

  async update(userId: string, id: string, data: UpdateSupplierDto) {
    const supplier = await this.prisma.supplier.update({ where: { id }, data });
    await this.audit.log(userId, 'UPDATE', 'Supplier', id);
    return supplier;
  }

  /**
   * Delete a supplier: permanently when nothing was ever bought from them,
   * otherwise archived so purchase history stays intact.
   *
   * `supplierProducts` (agreed price list) is excluded on purpose — it is
   * bookkeeping the admin can attach without any trade taking place, and it
   * cascades with the supplier. See `common/safe-delete.ts`.
   */
  private async supplierUsage(id: string) {
    const [purchaseOrders, invoices, payments, supplierReturns] = await this.prisma.$transaction([
      this.prisma.purchaseOrder.count({ where: { supplierId: id } }),
      this.prisma.invoice.count({ where: { supplierId: id } }),
      this.prisma.payment.count({ where: { supplierId: id } }),
      this.prisma.supplierReturn.count({ where: { supplierId: id } }),
    ]);
    return { purchaseOrders, invoices, payments, supplierReturns };
  }

  /**
   * Bring an archived supplier back into active use. Archiving only sets
   * `deletedAt` and clears `isActive`, so restoring is the exact inverse:
   * nothing was destroyed, and every document that referenced it still does.
   */
  async restore(userId: string, id: string) {
    const row = await this.prisma.supplier.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Supplier not found');
    if (!row.deletedAt) return { success: true, alreadyActive: true };
    await this.prisma.supplier.update({ where: { id }, data: { deletedAt: null, isActive: true } });
    await this.audit.log(userId, 'RESTORE', 'Supplier', id);
    return { success: true, alreadyActive: false };
  }

  /** Can this be deleted outright? `remove()` re-checks server-side. */
  async usage(id: string): Promise<UsageReport> {
    const counts = await this.supplierUsage(id);
    return { used: !isUnused(counts), usedBy: usedBy(counts) };
  }

  async remove(userId: string, id: string): Promise<SafeDeleteResult> {
    const supplier = await this.prisma.supplier.findUnique({ where: { id } });
    if (!supplier) throw new NotFoundException('Supplier not found');

    const counts = await this.supplierUsage(id);

    if (!isUnused(counts)) {
      const used = usedBy(counts);
      const parts: string[] = [];
      if (used.purchaseOrders) parts.push(`${used.purchaseOrders} purchase order(s)`);
      if (used.purchaseReturns) parts.push(`${used.purchaseReturns} return(s)`);
      if (used.expenses) parts.push(`${used.expenses} expense(s)`);
      const details = parts.length > 0 ? parts.join(', ') : 'linked transactions';
      throw new BadRequestException(
        `Cannot delete supplier "${supplier.name}" because it has existing relations (${details}).`,
      );
    }

    await this.prisma.supplier.delete({ where: { id } });
    await this.audit.log(userId, 'PURGE', 'Supplier', id);
    return { success: true, mode: 'PURGED', usedBy: {} };
  }

  async setSupplierPrice(userId: string, supplierId: string, productId: string, supplierPrice: number, currency = 'USD') {
    const sp = await this.prisma.supplierProduct.upsert({
      where: { supplierId_productId: { supplierId, productId } },
      update: { supplierPrice, currency },
      create: { supplierId, productId, supplierPrice, currency },
    });
    await this.audit.log(userId, 'SET_SUPPLIER_PRICE', 'SupplierProduct', sp.id, { supplierId, productId, supplierPrice });
    return sp;
  }

  async removeSupplierPrice(userId: string, id: string) {
    await this.prisma.supplierProduct.delete({ where: { id } });
    await this.audit.log(userId, 'DELETE', 'SupplierProduct', id);
    return { success: true };
  }

  // ---- Supplier returns ----

  supplierReturns(query: { supplierId?: string }) {
    return this.prisma.supplierReturn.findMany({ relationLoadStrategy: 'join',
      where: query.supplierId ? { supplierId: query.supplierId } : undefined,
      include: { supplier: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createSupplierReturn(userId: string, data: { supplierId: string; items: any[]; notes?: string }) {
    const number = await this.numbering.next('SUPPLIER_RETURN');
    // Priced from the lines, because a return left at zero is invisible to the
    // supplier's balance: it reduces what we owe by nothing at all, and the
    // goods appear to have gone back for free.
    const totalAmount = round2(
      (data.items ?? []).reduce(
        (sum: number, line: any) => sum + Number(line?.quantity ?? 0) * Number(line?.unitCost ?? 0),
        0,
      ),
    );
    const ret = await this.prisma.supplierReturn.create({
      data: { number, supplierId: data.supplierId, items: data.items, notes: data.notes, totalAmount },
    });
    await this.audit.log(userId, 'CREATE', 'SupplierReturn', ret.id, { number });
    return ret;
  }

  async updateSupplierReturn(userId: string, id: string, data: { status?: any; creditNoteRef?: string; notes?: string }) {
    const ret = await this.prisma.supplierReturn.update({ where: { id }, data });
    await this.audit.log(userId, 'UPDATE', 'SupplierReturn', id, data);
    return ret;
  }
}
