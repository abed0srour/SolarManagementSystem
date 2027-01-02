import { Prisma } from '@prisma/client';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { round2 } from '../common/calc';
import { dateRange, priorPeriod } from '../common/date-range';
import { paidShare } from '../common/paid-share';
import { businessDay } from '../common/business-day';
import { refundedMoney } from '../common/refund-cash';
import { openOrderBalances, supplierLedger } from '../suppliers/suppliers.service';
import { expandRevenueLines } from '../common/revenue';
import { calcOrderProfit } from '../common/order-profit';

/** A refund counts on the day it was completed; old ones have only the day they were raised. */
const completedIn = (period: Prisma.DateTimeFilter | undefined) =>
  period ? { OR: [{ completedAt: period }, { completedAt: null, createdAt: period }] } : {};

@Injectable()
export class ReportsService {
  constructor(private prisma: PrismaService) {}

  /**
   * The window a report covers, defaulting to the last thirty days.
   *
   * Parsed by the same helper every list and profile uses, so "1–31 March"
   * picked on the dashboard covers exactly the rows "1–31 March" picked on
   * the sales list does. It used to close the range at local-time midnight
   * while the lists closed it in UTC, which put the last few hours of the
   * final day in one and not the other.
   */
  private range(from?: string, to?: string) {
    const parsed = dateRange(from, to);
    return {
      gte: parsed?.gte ?? new Date(Date.now() - 30 * 24 * 3600 * 1000),
      lte: parsed?.lte ?? new Date(),
    };
  }

  /** Main dashboard: KPIs + charts data. */
  async dashboard(from?: string, to?: string) {
    const period = this.range(from, to);
    const saleWhere = { type: 'SALE' as const, deletedAt: null, status: { not: 'CANCELLED' as const }, issueDate: period };

    // One parallel burst — every sequential query here costs a full round-trip
    // to the remote database.
    //
    // Refunds against a cancelled invoice are left out. That invoice contributes
    // no revenue above and its order no profit below, so subtracting its refund
    // as well would take the same sale off twice and read as a loss that never
    // happened. This is the ordinary end state, not an edge case: refunding an
    // order in full cancels it, which voids its invoices.
    const completedRefunds = {
      deletedAt: null,
      status: 'COMPLETED' as const,
      ...completedIn(period),
      invoice: { status: { not: 'CANCELLED' as const } },
    };
    const [
      salesAgg,
      receivables,
      payables,
      invoiceCount,
      openClaims,
      pendingOrders,
      expensesAgg,
      activeInstallations,
      energyAgg,
      invoices,
      saleItems,
      products,
      stock,
      clientGroups,
      refundsAgg,
      returnedItems,
      newClientsCount,
      recentInvoices,
      profitOrders,
    ] = await Promise.all([
      this.prisma.invoice.aggregate({ where: saleWhere, _sum: { total: true, paidAmount: true } }),
      this.receivables(),
      this.payables(),
      this.prisma.invoice.count({ where: saleWhere }),
      this.prisma.warrantyClaim.count({ where: { status: { in: ['OPEN', 'SENT_TO_SUPPLIER'] } } }),
      this.prisma.salesOrder.count({ where: { status: 'PENDING' } }),
      this.prisma.expense.aggregate({ where: { deletedAt: null, expenseDate: period }, _sum: { amount: true } }),
      this.prisma.installation.count({ where: { deletedAt: null, status: { in: ['COMMISSIONED', 'ACTIVE'] } } }),
      this.prisma.energyReading.aggregate({ where: { readingDate: period }, _sum: { energyKwh: true } }),
      this.prisma.invoice.findMany({
        where: saleWhere,
        select: { issueDate: true, total: true, paidAmount: true },
        orderBy: { issueDate: 'asc' },
      }),
      // Top-level lines only, with each bundle's components attached — see
      // expandRevenueLines for why components are not queried directly. Only
      // ids here: a busy year sells the same few products thousands of times,
      // so their names and categories are fetched once, below.
      this.prisma.invoiceItem.findMany({ relationLoadStrategy: 'join',
        where: { invoice: saleWhere, parentItemId: null },
        select: {
          productId: true,
          quantity: true,
          lineTotal: true,
          isComposite: true,
          subItems: { select: { productId: true, quantity: true, lineTotal: true } },
        },
      }),
      this.prisma.product.findMany({
        where: { isActive: true, isService: false },
        select: { id: true, lowStockThreshold: true },
      }),
      this.prisma.stockLevel.groupBy({ by: ['productId'], _sum: { quantity: true } }),
      this.prisma.invoice.groupBy({
        by: ['clientId'],
        where: { ...saleWhere, clientId: { not: null } },
        _sum: { total: true },
        _count: { _all: true },
      }),
      this.prisma.refund.aggregate({ where: completedRefunds, _sum: { totalAmount: true } }),
      this.prisma.returnItem.findMany({ relationLoadStrategy: 'join',
        where: { condition: 'RESELLABLE', refund: completedRefunds },
        select: { quantity: true, costPrice: true, product: { select: { costPrice: true } } },
      }),
      this.prisma.client.count({ where: { deletedAt: null, createdAt: period } }),
      this.prisma.invoice.findMany({
        where: { type: 'SALE', deletedAt: null, issueDate: period },
        include: {
          client: { select: { id: true, name: true, phone: true } },
          items: { select: { product: { select: { name: true } }, quantity: true, lineTotal: true }, take: 2 },
        },
        orderBy: { issueDate: 'desc' },
        take: 50,
      }),
      // Profit is summed from the orders themselves rather than derived here.
      // PENDING is excluded because nothing has left the shelf yet, CANCELLED
      // because it never will.
      this.prisma.salesOrder.findMany({
        where: {
          deletedAt: null,
          orderDate: period,
          status: { notIn: ['PENDING', 'CANCELLED'] },
        },
        select: {
          discountType: true,
          discountValue: true,
          items: {
            where: { parentItemId: null },
            select: {
              quantity: true,
              lineTotal: true,
              isComposite: true,
              costPrice: true,
              product: { select: { costPrice: true } },
              subItems: {
                select: { quantity: true, lineTotal: true, product: { select: { costPrice: true } } },
              },
            },
          },
        },
      }),
    ]);

    // Sales by day (for chart)
    const byDay = new Map<string, { total: number; collected: number; count: number }>();
    for (const inv of invoices) {
      const day = businessDay(inv.issueDate);
      const cur = byDay.get(day) ?? { total: 0, collected: 0, count: 0 };
      cur.total = round2(cur.total + Number(inv.total));
      cur.collected = round2(cur.collected + Number(inv.paidAmount ?? 0));
      cur.count += 1;
      byDay.set(day, cur);
    }

    const soldIds = new Set<string>();
    for (const line of saleItems) {
      for (const l of [line, ...line.subItems]) if (l.productId) soldIds.add(l.productId);
    }
    const sold = await this.prisma.product.findMany({
      where: { id: { in: [...soldIds] } },
      select: { id: true, sku: true, name: true, subCategory: { select: { category: { select: { name: true } } } } },
    });
    const soldById = new Map(sold.map((p) => [p.id, p]));
    const withProduct = <T extends { productId: string | null }>(line: T) => ({ ...line, product: soldById.get(line.productId ?? '') ?? null });

    // Sales by category
    const byCategory = new Map<string, number>();
    const byProduct = new Map<string, { name: string; qty: number; revenue: number }>();
    // A bundle's charged price is split across its components, so category and
    // product revenue add back up to the invoice totals the KPIs report.
    for (const line of expandRevenueLines(saleItems.map((i) => ({ ...withProduct(i), subItems: i.subItems.map(withProduct) })))) {
      const cat = line.product.subCategory.category.name;
      byCategory.set(cat, round2((byCategory.get(cat) ?? 0) + line.revenue));
      const key = line.product.sku;
      const cur = byProduct.get(key) ?? { name: line.product.name, qty: 0, revenue: 0 };
      cur.qty += line.quantity;
      cur.revenue = round2(cur.revenue + line.revenue);
      byProduct.set(key, cur);
    }
    // Lines with no product at all (ad-hoc text, deposit invoices) carry revenue
    // that belongs to no SKU. It is in the headline revenue but has no category.
    const unattributed = round2(
      saleItems
        .filter((i) => !i.productId && !i.isComposite)
        .reduce((s, i) => s + Number(i.lineTotal), 0),
    );
    if (unattributed !== 0) byCategory.set('Other', round2((byCategory.get('Other') ?? 0) + unattributed));
    const revenue = Number(salesAgg._sum.total ?? 0);

    // Completed refunds reduce revenue; resellable returns went back into
    // stock, so their cost also leaves COGS (damaged returns stay a sunk cost).
    const refunds = Number(refundsAgg._sum.totalAmount ?? 0);
    const returnedCogs = returnedItems.reduce((s, ri) => s + Number(ri.product?.costPrice ?? ri.costPrice ?? 0) * ri.quantity, 0);
    const netRevenue = round2(revenue - refunds);

    /**
     * Gross profit, summed from what each order actually made.
     *
     * Deriving it here from invoice lines overstated it. Revenue is taken from
     * the invoice header, which counts every line, while cost was summed only
     * over lines that resolve to a product — so a deposit line, an ad-hoc typed
     * line, or an invoice whose product links were lost contributed revenue
     * with no cost against it and read as pure profit.
     *
     * Each order already knows its own margin, and that calculation walks every
     * line including a bundle's components, so summing them cannot drift from
     * the orders the way a parallel derivation did.
     *
     * Refunds are applied the same way as before: the money handed back leaves
     * profit, and a resellable return's cost leaves with it because the goods
     * went back on the shelf. A damaged return stays a sunk cost.
     */
    const orderProfit = round2(profitOrders.reduce((sum, order) => sum + calcOrderProfit(order).profit, 0));
    const grossProfit = round2(orderProfit - refunds + returnedCogs);

    // Low stock count
    const onHand = new Map(stock.map((s) => [s.productId, Number(s._sum.quantity ?? 0)]));
    const lowStockCount = products.filter((p) => (onHand.get(p.id) ?? 0) <= p.lowStockThreshold).length;

    // Top clients by billed revenue in the period (all clients with sales, sorted)
    const clientRows = await this.prisma.client.findMany({
      where: { id: { in: clientGroups.map((g) => g.clientId!).filter(Boolean) } },
      select: { id: true, name: true, phone: true },
    });
    const clientMap = new Map(clientRows.map((c) => [c.id, c]));
    const topClients = clientGroups
      .map((g) => {
        const client = clientMap.get(g.clientId!);
        return {
          clientId: g.clientId,
          name: client?.name ?? '—',
          phone: client?.phone ?? '',
          invoices: g._count._all,
          revenue: round2(Number(g._sum.total ?? 0)),
        };
      })
      .sort((a, b) => b.revenue - a.revenue);

    const topProducts = [...byProduct.entries()]
      .map(([sku, v]) => ({ sku, ...v }))
      .sort((a, b) => b.revenue - a.revenue);

    const recentTransactions = recentInvoices.map((inv) => ({
      id: inv.id,
      number: inv.number,
      clientName: inv.client?.name ?? 'Walk-in Customer',
      date: inv.issueDate,
      status: inv.status,
      total: Number(inv.total),
      paidAmount: Number(inv.paidAmount),
      itemsSummary: inv.items.map((i) => `${i.product?.name ?? 'Item'} (x${i.quantity})`).join(', ') || 'General Sale',
    }));

    /*
     * The immediately preceding window of the same length, so "vs previous" is
     * always like-for-like: last 7 days against the 7 before, a month against
     * the month before. Comparing to a fixed calendar period instead would make
     * a 10-day range look catastrophic against a full month.
     */
    const prior = priorPeriod(period);
    const priorRefunds = { ...completedRefunds, ...completedIn(prior) };
    const priorSaleWhere = { type: 'SALE' as const, deletedAt: null, status: { not: 'CANCELLED' as const }, issueDate: prior };

    const [priorAgg, priorInvoiceCount, priorExpenses, priorProfitOrders, orderStatusGroups, priorNewClientsCount] = await Promise.all([
      this.prisma.invoice.aggregate({ where: priorSaleWhere, _sum: { total: true, paidAmount: true } }),
      this.prisma.invoice.count({ where: priorSaleWhere }),
      this.prisma.expense.aggregate({ where: { deletedAt: null, expenseDate: prior }, _sum: { amount: true } }),
      // Same basis as the current period, or the comparison would measure two
      // different definitions against each other.
      this.prisma.salesOrder.findMany({
        where: { deletedAt: null, orderDate: prior, status: { notIn: ['PENDING', 'CANCELLED'] } },
        select: {
          discountType: true,
          discountValue: true,
          items: {
            where: { parentItemId: null },
            select: {
              quantity: true,
              lineTotal: true,
              isComposite: true,
              costPrice: true,
              product: { select: { costPrice: true } },
              subItems: { select: { quantity: true, lineTotal: true, product: { select: { costPrice: true } } } },
            },
          },
        },
      }),
      this.prisma.salesOrder.groupBy({
        by: ['status'],
        where: { deletedAt: null, orderDate: period },
        _count: { _all: true },
      }),
      this.prisma.client.count({ where: { deletedAt: null, createdAt: prior } }),
    ]);

    const priorGrossFromOrders = round2(priorProfitOrders.reduce((sum, o) => sum + calcOrderProfit(o).profit, 0));
    const priorRevenue = Number(priorAgg._sum.total ?? 0);
    const priorExpenseTotal = Number(priorExpenses._sum.amount ?? 0);
    // Refunds come off last period as they do off this one.
    const [priorRefunded, priorReturned] = await Promise.all([
      this.prisma.refund.aggregate({ where: priorRefunds, _sum: { totalAmount: true } }),
      this.prisma.returnItem.findMany({
        where: { condition: 'RESELLABLE', refund: priorRefunds },
        select: { quantity: true, costPrice: true, product: { select: { costPrice: true } } },
      }),
    ]);
    const priorReturnedCost = priorReturned.reduce((s, ri) => s + Number(ri.product?.costPrice ?? ri.costPrice ?? 0) * ri.quantity, 0);
    const priorGross = round2(priorGrossFromOrders - Number(priorRefunded._sum.totalAmount ?? 0) + priorReturnedCost);

    /** Percentage change, or null when there is no baseline to compare against. */
    const delta = (now: number, before: number): number | null =>
      before === 0 ? null : round2(((now - before) / Math.abs(before)) * 100);

    const netProfitNow = round2(grossProfit - Number(expensesAgg._sum.amount ?? 0));

    return {
      topClients,
      topProducts,
      recentTransactions,
      previous: {
        revenue: priorRevenue,
        collected: Number(priorAgg._sum.paidAmount ?? 0),
        grossProfit: priorGross,
        expenses: priorExpenseTotal,
        invoiceCount: priorInvoiceCount,
        netProfit: round2(priorGross - priorExpenseTotal),
        newClients: priorNewClientsCount,
      },
      deltas: {
        revenue: delta(revenue, priorRevenue),
        collected: delta(Number(salesAgg._sum.paidAmount ?? 0), Number(priorAgg._sum.paidAmount ?? 0)),
        grossProfit: delta(grossProfit, priorGross),
        expenses: delta(Number(expensesAgg._sum.amount ?? 0), priorExpenseTotal),
        invoiceCount: delta(invoiceCount, priorInvoiceCount),
        netProfit: delta(netProfitNow, round2(priorGross - priorExpenseTotal)),
        newClients: delta(newClientsCount, priorNewClientsCount),
      },
      /** Doughnut: where orders currently sit in the fulfilment pipeline. */
      orderStatus: orderStatusGroups.map((g) => ({ status: g.status, count: g._count._all })),
      /** Doughnut: how much of what was billed has actually been collected. */
      collectionMix: [
        { key: 'collected', value: Number(salesAgg._sum.paidAmount ?? 0) },
        { key: 'outstanding', value: round2(Math.max(0, revenue - Number(salesAgg._sum.paidAmount ?? 0))) },
      ],
      kpis: {
        revenue,
        refunds,
        netRevenue,
        collected: Number(salesAgg._sum.paidAmount ?? 0),
        grossProfit,
        invoiceCount,
        accountsReceivable: round2(receivables.reduce((s, r) => s + r.balance, 0)),
        accountsPayable: round2(payables.reduce((s, r) => s + r.balance, 0)),
        openClaims,
        pendingOrders,
        lowStockCount,
        expenses: Number(expensesAgg._sum.amount ?? 0),
        netProfit: round2(grossProfit - Number(expensesAgg._sum.amount ?? 0)),
        activeInstallations,
        energyKwh: Number(energyAgg._sum.energyKwh ?? 0),
        newClientsCount,
      },
      salesByDay: [...byDay.entries()].map(([date, v]) => ({ date, total: v.total, collected: v.collected, count: v.count })),
      salesByCategory: [...byCategory.entries()].map(([category, total]) => ({ category, total })),
    };
  }

  /** Sales and profit per product over a period. */
  async profitByProduct(from?: string, to?: string) {
    const period = this.range(from, to);
    // Cancelled invoices are already out of `soldLines`, so their refunds have
    // to come out too — otherwise a fully refunded order, which the refund flow
    // cancels, subtracts quantity and revenue that was never counted.
    const completedRefunds = {
      deletedAt: null,
      status: 'COMPLETED' as const,
      ...completedIn(period),
      invoice: { status: { not: 'CANCELLED' as const } },
    };
    const [soldLines, returns] = await Promise.all([
      this.prisma.invoiceItem.findMany({
        relationLoadStrategy: 'join',
        where: { invoice: { type: 'SALE', deletedAt: null, status: { not: 'CANCELLED' }, issueDate: period }, parentItemId: null },
        include: {
          invoice: { select: { total: true, shippingFee: true } },
          product: { select: { sku: true, name: true, costPrice: true } },
          subItems: {
            select: {
              quantity: true,
              lineTotal: true,
              product: { select: { sku: true, name: true, costPrice: true } },
            },
          },
        },
      }),
      this.prisma.returnItem.findMany({
        relationLoadStrategy: 'join',
        where: { refund: completedRefunds },
        include: { refund: { select: { invoiceId: true } }, product: { select: { sku: true, name: true, costPrice: true } } },
      }),
    ]);

    // An order discount sits on the invoice, not its lines: take each line's part of it off.
    const byInvoice = new Map<string, typeof soldLines>();
    for (const line of soldLines) byInvoice.set(line.invoiceId, [...(byInvoice.get(line.invoiceId) ?? []), line]);
    const paidLines = [...byInvoice.values()].flatMap((lines) => {
      const share = paidShare({ ...lines[0].invoice, items: lines });
      return lines.map((line) => ({ ...line, lineTotal: round2(Number(line.lineTotal) * share) }));
    });

    // A returned bundle is recorded by name; its parts are on the invoice it was sold on.
    const bundles = returns.filter((r) => !r.productId && r.description);
    const bundleItems = bundles.length
      ? await this.prisma.invoiceItem.findMany({
          where: { invoiceId: { in: bundles.map((r) => r.refund.invoiceId) } },
          include: { product: { select: { sku: true, name: true, costPrice: true } } },
        })
      : [];

    const map = new Map<string, { name: string; qty: number; revenue: number; cost: number }>();
    for (const line of expandRevenueLines(paidLines)) {
      const cur = map.get(line.product.sku) ?? { name: line.product.name, qty: 0, revenue: 0, cost: 0 };
      cur.qty += line.quantity;
      cur.revenue = round2(cur.revenue + line.revenue);
      cur.cost = round2(cur.cost + Number(line.product.costPrice) * line.quantity);
      map.set(line.product.sku, cur);
    }
    for (const bundle of bundles) {
      const items = bundleItems.filter((i) => i.invoiceId === bundle.refund.invoiceId);
      const header = items.find((i) => i.isComposite && !i.parentItemId && i.description === bundle.description);
      if (!header) continue;
      const returned = {
        isComposite: true,
        quantity: bundle.quantity,
        lineTotal: Number(bundle.unitPrice) * bundle.quantity,
        product: null,
        subItems: items.filter((i) => i.parentItemId === header.id),
      };
      for (const part of expandRevenueLines([returned])) {
        const cur = map.get(part.product.sku) ?? { name: part.product.name, qty: 0, revenue: 0, cost: 0 };
        cur.qty -= part.quantity;
        cur.revenue = round2(cur.revenue - part.revenue);
        if (bundle.condition === 'RESELLABLE') cur.cost = round2(cur.cost - Number(part.product.costPrice) * part.quantity);
        map.set(part.product.sku, cur);
      }
    }
    for (const ri of returns) {
      if (!ri.product) continue; // custom items are not products, so have no row here
      const cur = map.get(ri.product.sku) ?? { name: ri.product.name, qty: 0, revenue: 0, cost: 0 };
      cur.qty -= ri.quantity;
      cur.revenue = round2(cur.revenue - Number(ri.unitPrice) * ri.quantity);
      if (ri.condition === 'RESELLABLE') cur.cost = round2(cur.cost - Number(ri.product.costPrice) * ri.quantity);
      map.set(ri.product.sku, cur);
    }
    return [...map.entries()]
      .map(([sku, v]) => ({
        sku,
        ...v,
        profit: round2(v.revenue - v.cost),
        marginPct: v.revenue ? round2(((v.revenue - v.cost) / v.revenue) * 100) : 0,
      }))
      .sort((a, b) => b.profit - a.profit);
  }

  /** Inventory valuation at cost and at sale price. */
  async inventoryValuation() {
    const products = await this.prisma.product.findMany({
      where: { isActive: true },
      select: {
        sku: true,
        name: true,
        costPrice: true,
        salePrice: true,
        subCategory: { select: { name: true, category: { select: { name: true } } } },
        stockLevels: { select: { quantity: true } },
      },
    });
    const rows = products.map((p) => {
      const qty = p.stockLevels.reduce((s, l) => s + Number(l.quantity), 0);
      return {
        sku: p.sku,
        name: p.name,
        category: p.subCategory.category.name,
        subCategory: p.subCategory.name,
        quantity: qty,
        costValue: round2(qty * Number(p.costPrice)),
        saleValue: round2(qty * Number(p.salePrice)),
      };
    });
    return {
      rows,
      totalCostValue: round2(rows.reduce((s, r) => s + r.costValue, 0)),
      totalSaleValue: round2(rows.reduce((s, r) => s + r.saleValue, 0)),
    };
  }

  /** Accounts receivable: open sale invoices with aging bucket. */
  async receivables() {
    const invoices = await this.prisma.invoice.findMany({ relationLoadStrategy: 'join',
      where: { type: 'SALE', deletedAt: null, status: { notIn: ['CANCELLED', 'PAID'] } },
      select: { id: true, number: true, dueDate: true, total: true, paidAmount: true, client: { select: { name: true } } },
      orderBy: { dueDate: 'asc' },
    });
    const now = Date.now();
    // A refund comes off the bill, as it does on the client's own page.
    const refunds = invoices.length
      ? await this.prisma.refund.groupBy({
          by: ['invoiceId'],
          where: { invoiceId: { in: invoices.map((i) => i.id) }, deletedAt: null, status: 'COMPLETED' },
          _sum: { totalAmount: true },
        })
      : [];
    const refunded = new Map(refunds.map((r) => [r.invoiceId, Number(r._sum.totalAmount ?? 0)]));
    const open = invoices.map((inv) => {
      const balance = round2(Math.max(0, Number(inv.total) - (refunded.get(inv.id) ?? 0) - Number(inv.paidAmount)));
      const daysOverdue = inv.dueDate ? Math.max(0, Math.floor((now - inv.dueDate.getTime()) / 86400000)) : 0;
      const bucket = daysOverdue === 0 ? 'current' : daysOverdue <= 30 ? '1-30' : daysOverdue <= 60 ? '31-60' : daysOverdue <= 90 ? '61-90' : '90+';
      return { id: inv.id, number: inv.number, client: inv.client?.name, dueDate: inv.dueDate, total: Number(inv.total), paidAmount: Number(inv.paidAmount), balance, daysOverdue, bucket };
    });
    return open.filter((r) => r.balance >= 0.01);
  }

  /**
   * Accounts payable: purchase orders still to be paid. Worked out as the
   * supplier page does it, since buying raises no purchase invoice.
   */
  async payables() {
    const { ordersBySupplier, onAccount, standalone } = await supplierLedger(this.prisma);
    const suppliers = await this.prisma.supplier.findMany({
      where: { id: { in: [...ordersBySupplier.keys()] } },
      select: { id: true, name: true },
    });
    const names = new Map(suppliers.map((s) => [s.id, s.name]));
    return [...ordersBySupplier.entries()]
      .flatMap(([supplierId, orders]) =>
        openOrderBalances(orders, (onAccount.get(supplierId) ?? 0) + (standalone.get(supplierId) ?? 0)).map(
          ({ order, balance }) => {
            const total = round2(Number(order.total) - Number(order.returnedAmount ?? 0));
            return {
              id: order.id,
              number: order.number,
              supplier: names.get(supplierId),
              date: order.createdAt,
              total,
              paidAmount: round2(total - balance),
              balance,
            };
          },
        ),
      )
      .sort((a, b) => a.date.getTime() - b.date.getTime());
  }

  /**
   * Cash flow per day. The days and totals are the cash drawer alone; other ways
   * of paying are totalled beside it, and store credit is no money at all.
   */
  async cashFlow(from?: string, to?: string) {
    const period = this.range(from, to);
    const [payments, expenses, refunds] = await Promise.all([
      this.prisma.payment.findMany({
        where: { deletedAt: null, paymentDate: period, method: { not: 'STORE_CREDIT' } },
        select: { direction: true, amount: true, paymentDate: true, method: true },
      }),
      this.prisma.expense.findMany({
        where: { deletedAt: null, expenseDate: period, paymentMethod: { not: 'STORE_CREDIT' } },
        select: { amount: true, expenseDate: true, paymentMethod: true },
      }),
      this.cashRefunds(period),
    ]);

    const moves = [
      ...payments.map((p) => ({ method: p.method, at: p.paymentDate, in: p.direction === 'INCOMING', amount: Number(p.amount) })),
      ...expenses.map((e) => ({ method: e.paymentMethod, at: e.expenseDate, in: false, amount: Number(e.amount) })),
      ...refunds.map((r) => ({ method: 'CASH', at: r.at, in: false, amount: r.amount })),
    ];
    const byDay = new Map<string, { in: number; out: number }>();
    const byMethod = new Map<string, { in: number; out: number }>();
    const add = (map: Map<string, { in: number; out: number }>, key: string, move: { in: boolean; amount: number }) => {
      const cur = map.get(key) ?? { in: 0, out: 0 };
      if (move.in) cur.in = round2(cur.in + move.amount);
      else cur.out = round2(cur.out + move.amount);
      map.set(key, cur);
    };
    for (const move of moves) {
      add(byMethod, move.method, move);
      if (move.method === 'CASH') add(byDay, businessDay(move.at), move);
    }
    const cash = byMethod.get('CASH') ?? { in: 0, out: 0 };
    return {
      days: [...byDay.entries()]
        .map(([date, v]) => ({ date, ...v, net: round2(v.in - v.out) }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      totalIn: cash.in,
      totalOut: cash.out,
      net: round2(cash.in - cash.out),
      other: [...byMethod.entries()]
        .filter(([method]) => method !== 'CASH')
        .map(([method, v]) => ({ method, ...v, net: round2(v.in - v.out) })),
    };
  }

  /** Cash handed back by the period's completed cash refunds. */
  private async cashRefunds(period: { gte: Date; lte: Date }) {
    const completed = { deletedAt: null, status: 'COMPLETED' as const };
    const [recorded, raised] = await Promise.all([
      // Refunds say what cash they gave and when.
      this.prisma.refund.findMany({
        where: { ...completed, completedAt: period, cashAmount: { gt: 0 } },
        select: { completedAt: true, cashAmount: true },
      }),
      // Older ones do not, so it is worked out from the sale.
      this.prisma.refund.findMany({
        where: { ...completed, completedAt: null, method: 'CASH', createdAt: period },
        select: { id: true, invoiceId: true, createdAt: true },
      }),
    ]);
    const paidOut = recorded.map((r) => ({ at: r.completedAt!, amount: Number(r.cashAmount) }));
    if (!raised.length) return paidOut;
    // Every refund and payment of those sales: what an earlier one gave back counts.
    const invoices = await this.prisma.invoice.findMany({
      relationLoadStrategy: 'join',
      where: { id: { in: raised.map((r) => r.invoiceId) } },
      select: {
        id: true,
        total: true,
        exchangeRate: true,
        refunds: {
          where: completed,
          select: { id: true, method: true, totalAmount: true, createdAt: true, completedAt: true, cashAmount: true, creditAmount: true },
        },
        payments: { where: { deletedAt: null }, select: { direction: true, amount: true, exchangeRate: true, createdAt: true } },
      },
    });
    const given = new Map(invoices.map((i) => [i.id, refundedMoney(i, i.refunds, i.payments)]));
    const older = raised.map((r) => ({ at: r.createdAt, amount: given.get(r.invoiceId)?.get(r.id) ?? 0 })).filter((r) => r.amount > 0);
    return [...paidOut, ...older];
  }

  /** Warranty claims summary. */
  async warrantyReport() {
    const byStatus = await this.prisma.warrantyClaim.groupBy({ by: ['status'], _count: true });
    const byProduct = await this.prisma.warrantyClaim.groupBy({
      by: ['productId'],
      _count: true,
      orderBy: { _count: { productId: 'desc' } },
      take: 10,
    });
    const products = await this.prisma.product.findMany({
      where: { id: { in: byProduct.map((b) => b.productId) } },
      select: { id: true, sku: true, name: true },
    });
    const productMap = new Map(products.map((p) => [p.id, p]));
    return {
      byStatus: byStatus.map((s) => ({ status: s.status, count: s._count })),
      byProduct: byProduct.map((b) => ({ product: productMap.get(b.productId), count: b._count })),
    };
  }

  /** Reorder suggestions based on 90-day sales velocity vs current stock. */
  async reorderSuggestions() {
    const since = new Date(Date.now() - 90 * 24 * 3600 * 1000);
    // Not a groupBy: a bundle's components are stored at their per-bundle
    // quantity, so selling the same bundle five times has to multiply through
    // or velocity — and therefore the reorder point — comes out five times low.
    const soldLines = await this.prisma.invoiceItem.findMany({
      relationLoadStrategy: 'join',
      where: { invoice: { type: 'SALE', deletedAt: null, status: { not: 'CANCELLED' }, issueDate: { gte: since } }, parentItemId: null },
      include: {
        product: { select: { id: true } },
        subItems: { select: { quantity: true, lineTotal: true, product: { select: { id: true } } } },
      },
    });
    const items = [...
      expandRevenueLines(soldLines)
        .reduce((m, l) => m.set(l.product.id, (m.get(l.product.id) ?? 0) + l.quantity), new Map<string, number>())
        .entries()
    ].map(([productId, qty]) => ({ productId, _sum: { quantity: qty } }));
    const products = await this.prisma.product.findMany({
      where: { isActive: true, isService: false },
      select: { id: true, sku: true, name: true, lowStockThreshold: true, stockLevels: { select: { quantity: true } } },
    });
    const soldMap = new Map(items.map((i) => [i.productId, Number(i._sum.quantity ?? 0)]));
    return products
      .map((p) => {
        const stock = p.stockLevels.reduce((s, l) => s + Number(l.quantity), 0);
        const sold90 = soldMap.get(p.id) ?? 0;
        const dailyVelocity = sold90 / 90;
        const daysOfStock = dailyVelocity > 0 ? Math.floor(stock / dailyVelocity) : null;
        const suggestedOrder = dailyVelocity > 0 ? Math.max(0, Math.ceil(dailyVelocity * 30 - stock)) : 0;
        return { sku: p.sku, name: p.name, stock, sold90, daysOfStock, suggestedOrder, isLow: stock <= p.lowStockThreshold };
      })
      .filter((r) => r.isLow || (r.daysOfStock !== null && r.daysOfStock < 30))
      .sort((a, b) => (a.daysOfStock ?? 9999) - (b.daysOfStock ?? 9999));
  }
}
