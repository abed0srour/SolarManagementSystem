import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, PaymentMethod } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import { StockService } from '../inventory/stock.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from '../payments/payments.service';
import { calcDocTotals, calcLine, round2 } from '../common/calc';
import { dateWhere } from '../common/date-range';
import { buildCompositeItems, withPieceQuantities, writeSubItems, bundleParts } from '../common/composite-items';
import { generatePickupCode } from '../common/pickup-code';
import { calcOrderProfit } from '../common/order-profit';
import { assertCustomLines, isCustomLine } from './custom-items';
import { describeSerialMismatches, serialMismatches, straySerials } from './serial-requirements';
import { netStockOut } from './stock-out';
import { ORDER_CHANGED, orderVersion } from './order-version';
import { SafeDeleteResult, UsageReport, isUnused, usedBy } from '../common/safe-delete';
import { paymentPartId, paymentPartIds, assertSameRequest, recordOnce } from '../common/repeat-payment';
import { completedRefunds } from '../common/refund-cash';
import type { SalesOrderDto, UpdateSalesOrderDto } from './sales-orders.controller';

/**
 * Whether an order's active invoices still add up to what the order says.
 *
 * They can drift apart: an invoice records the order as it stood when raised,
 * and an order edited afterwards leaves it describing a sale that no longer
 * exists. It matters because every figure on the dashboard is computed from
 * invoices, so a drifted invoice quietly misreports revenue and receivables
 * while the order screen looks perfectly correct.
 */
function invoiceAgreement(order: { total: any; invoices?: { status: string; total: any }[] }) {
  const active = (order.invoices ?? []).filter((i) => i.status !== 'CANCELLED');
  if (!active.length) return { invoicedTotal: 0, invoiceOutOfDate: false };
  const invoicedTotal = round2(active.reduce((sum, i) => sum + Number(i.total), 0));
  return {
    invoicedTotal,
    invoiceOutOfDate: Math.abs(invoicedTotal - Number(order.total)) > 0.01,
  };
}

@Injectable()
export class SalesOrdersService {
  private readonly logger = new Logger(SalesOrdersService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    private stock: StockService,
    private invoices: InvoicesService,
    private payments: PaymentsService,
  ) {}

  /**
   * Whether this order can still be cancelled, and if not, why.
   *
   * Confirming an order does NOT make it uncancellable — a customer can back out
   * any time before the goods leave, and `cancel()` puts the stock back. What
   * makes it uncancellable is the goods or the money having moved:
   *
   *  - COLLECTED — the customer walked out with it. Restoring stock here would
   *    invent inventory that is physically gone.
   *  - DELIVERED — same, via the delivery flow; a refund is the correct route.
   *  - HAS_PAYMENTS — money was taken, so it has to be refunded first.
   *
   * A fully refunded order is the exception to all three: the goods came back
   * and the money went home, so there is nothing left to protect and cancelling
   * is the only way to close the order out.
   *
   * Computed here rather than in the UI so the button and the endpoint can never
   * disagree about what is allowed. `cancel()` re-checks all of it server-side.
   */
  private cancelInfo(
    order: {
      status: string;
      claimedAt?: Date | null;
      invoices?: { status: string; paidAmount: any; deletedAt?: Date | null }[];
    },
    fullyRefunded = false,
    refundWaiting = false,
  ): { cancellable: boolean; cancelBlockedReason: string | null } {
    const active = (order.invoices ?? []).filter((i) => i.status !== 'CANCELLED' && !i.deletedAt);
    const reason =
      order.status === 'CANCELLED' ? 'ALREADY_CANCELLED'
      : refundWaiting ? 'REFUND_WAITING'
      : fullyRefunded ? null
      : order.status === 'DELIVERED' ? 'DELIVERED'
      : order.claimedAt ? 'COLLECTED'
      : active.some((i) => Number(i.paidAmount) > 0) ? 'HAS_PAYMENTS'
      : null;
    return { cancellable: reason === null, cancelBlockedReason: reason };
  }

  /**
   * Whether refunds have given back everything the order charged for.
   *
   * Refunds hang off invoices rather than the order, so nothing in the order's
   * own status says a sale was undone — a fully refunded order still reads
   * DELIVERED. Deriving the flag here, next to the other derived figures, keeps
   * the list, the detail page and `cancel()` reading one rule.
   *
   * Compared on money, not quantities: a refund can give back part of a line's
   * value (a restocking deduction, a discounted return), and what decides
   * whether the sale still stands is whether any of it is still owed.
   */
  private refundInfo(total: any, refundedTotal: number) {
    const charged = Number(total);
    return { refundedTotal, fullyRefunded: charged > 0 && refundedTotal >= charged - 0.01 };
  }

  /**
   * Per order id: the money refunds have given back, and the orders with a
   * refund still waiting for a decision.
   *
   * One query for a page of orders rather than one per row: refunds are keyed
   * by invoice, so the sums are folded back through each order's own invoice
   * list. Only a completed refund has moved goods or money. One that is waiting
   * may yet be rejected, so it gives nothing back, but it does hold the order.
   */
  private async refundsByOrder(
    orders: { id: string; invoices?: { id: string }[] }[],
    db: Prisma.TransactionClient = this.prisma,
  ) {
    const refunded: Record<string, number> = {};
    const waiting = new Set<string>();
    const invoiceIds = orders.flatMap((o) => (o.invoices ?? []).map((i) => i.id));
    if (!invoiceIds.length) return { refunded, waiting };
    const grouped = await db.refund.groupBy({
      by: ['invoiceId', 'status'],
      where: { invoiceId: { in: invoiceIds }, deletedAt: null, status: { not: 'REJECTED' } },
      _sum: { totalAmount: true },
    });
    for (const order of orders) {
      const own = new Set((order.invoices ?? []).map((i) => i.id));
      for (const g of grouped) {
        if (!own.has(g.invoiceId)) continue;
        if (g.status !== 'COMPLETED') waiting.add(order.id);
        else refunded[order.id] = round2((refunded[order.id] ?? 0) + Number(g._sum.totalAmount ?? 0));
      }
    }
    return { refunded, waiting };
  }

  /**
   * Pieces per product that completed refunds have already taken back, whether
   * they went on the shelf or were written off as damaged. Read from every
   * completed refund, deleted ones included: their goods did come back.
   */
  private async returnedPieces(db: Prisma.TransactionClient, invoiceIds: string[]) {
    const pieces = new Map<string, number>();
    const add = (productId: string, quantity: number) => pieces.set(productId, (pieces.get(productId) ?? 0) + quantity);
    if (!invoiceIds.length) return pieces;
    const items = await db.returnItem.findMany({
      where: { refund: { invoiceId: { in: invoiceIds }, status: 'COMPLETED' } },
      select: { productId: true, description: true, quantity: true, refund: { select: { invoiceId: true } } },
    });
    // Lines with no product may be bundles, whose parts are on their invoice.
    const named = new Map<string, Map<string, number>>();
    for (const item of items) {
      if (item.productId) add(item.productId, item.quantity);
      else if (item.description) {
        const names = named.get(item.refund.invoiceId) ?? new Map<string, number>();
        names.set(item.description, (names.get(item.description) ?? 0) + item.quantity);
        named.set(item.refund.invoiceId, names);
      }
    }
    for (const [invoiceId, names] of named) {
      const lines = await db.invoiceItem.findMany({ where: { invoiceId } });
      for (const [name, quantity] of names) {
        for (const [productId, part] of bundleParts(lines, name, 0, quantity)) add(productId, part.quantity);
      }
    }
    return pieces;
  }

  /**
   * What the order is worth and what is still owed on it, once refunds are
   * taken off.
   *
   * A refund gives part of the sale back, so the order stops being worth what it
   * charged. `netTotal` is what the customer is finally being asked for, and it
   * is the yardstick the other two figures are measured against: paid is capped
   * at it, because money that went back out with the goods is no longer held
   * against this sale. Without the cap a refunded order reads as having paid
   * more than it owes and the three figures on the row stop adding up; without
   * the net total, an order refunded before it was ever paid still shows the
   * whole original bill as due.
   *
   * A cancelled order owes nothing whatever its history — its invoices are
   * voided, so there is no bill left to settle.
   *
   * All derived, never written back onto the invoice. An invoice records what
   * was billed at the time, and the ledger built on it already accounts for
   * refunds its own way — revenue subtracts them, the cash-flow report counts
   * the money leaving the till — so amending it here would take every refund
   * off twice.
   */
  private moneyInfo(
    order: { status: string; total: any; invoices?: { status: string; total: any; paidAmount: any }[] },
    refundedTotal: number,
  ) {
    const active = (order.invoices ?? []).filter((i) => i.status !== 'CANCELLED');
    const received = round2(active.reduce((s, i) => s + Number(i.paidAmount), 0));
    const netTotal = round2(Math.max(0, Number(order.total) - refundedTotal));
    const paidAmount = round2(Math.min(received, netTotal));
    const outstanding = order.status === 'CANCELLED' ? 0 : round2(Math.max(0, netTotal - paidAmount));
    const paymentStatus =
      netTotal > 0 && paidAmount >= netTotal - 0.01 ? 'PAID' : paidAmount > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
    return { netTotal, paidAmount, outstanding, paymentStatus };
  }

  /**
   * Whether this order is a tab still being added to.
   *
   * The flag alone is not enough: it stays set after confirmation as a record
   * of how the order was raised, so reading it on its own would report a
   * delivered order as still open. Open means the flag *and* a status that
   * has not yet locked the order.
   */
  private openInvoiceInfo(order: { isOpenInvoice?: boolean; status: string }) {
    const openInvoice = Boolean(order.isOpenInvoice) && order.status === 'PENDING';
    return {
      openInvoice,
      // One name for the rule the list, the detail page and `update()` all
      // apply, so a screen can never offer an edit the API will refuse.
      editable: order.status === 'PENDING',
    };
  }

  /**
   * The orders, among those matching `where`, with money in and money still owed.
   * A return shrinks the bill but leaves the invoice's saved status behind, so
   * each order with money in is worked out the way its row is.
   */
  private async partlyPaidIds(where: Prisma.SalesOrderWhereInput): Promise<string[]> {
    const paidInto = await this.prisma.salesOrder.findMany({
      relationLoadStrategy: 'join',
      where: { ...where, invoices: { some: { deletedAt: null, status: { not: 'CANCELLED' }, paidAmount: { gt: 0 } } } },
      select: {
        id: true,
        status: true,
        total: true,
        invoices: { where: { deletedAt: null }, select: { id: true, status: true, total: true, paidAmount: true } },
      },
    });
    const { refunded } = await this.refundsByOrder(paidInto);
    return paidInto
      .filter((o) => this.moneyInfo(o, refunded[o.id] ?? 0).paymentStatus === 'PARTIALLY_PAID')
      .map((o) => o.id);
  }

  async findAll(query: {
    search?: string;
    status?: string;
    paymentStatus?: string;
    clientId?: string;
    openInvoice?: string;
    from?: string;
    to?: string;
    page?: number;
    pageSize?: number;
    archived?: string;
  }) {
    // `archived=true` shows the archive instead of the active list.
    const where: Prisma.SalesOrderWhereInput =
      query.archived === 'true' ? { deletedAt: { not: null } } : { deletedAt: null };
    if (query.status) where.status = query.status as any;
    // Sales history for a date or a span of them. `orderDate` rather than
    // `createdAt`: an order back-dated to when the sale actually happened
    // belongs in that day's history, not in the day it was typed up.
    Object.assign(where, dateWhere('orderDate', query.from, query.to));
    /*
     * `openInvoice=true` is the counter's own list: tabs still running. It is
     * not the same as `status=PENDING`, which also holds every order somebody
     * raised and never confirmed. `false` is the complement — everything that
     * is not a live tab — so the two together are the whole list.
     */
    if (query.openInvoice === 'true') {
      where.isOpenInvoice = true;
      where.status = 'PENDING';
    } else if (query.openInvoice === 'false') {
      where.NOT = { isOpenInvoice: true, status: 'PENDING' };
    }
    // paymentStatus is derived from the sum of paidAmount across this order's
    // non-cancelled invoices (see moneyInfo), not a stored column. UNPAID
    // means that sum is zero, i.e. every invoice is either cancelled or has
    // paid nothing — expressible as a relation filter without raw SQL.
    if (query.paymentStatus === 'UNPAID') {
      where.invoices = { every: { OR: [{ deletedAt: { not: null } }, { status: 'CANCELLED' }, { paidAmount: { lte: 0 } }] } };
      // A cancelled order is owed nothing.
      where.status ??= { not: 'CANCELLED' };
    }
    if (query.clientId) where.clientId = query.clientId;
    if (query.search) {
      where.OR = [
        { number: { contains: query.search, mode: 'insensitive' } },
        { client: { name: { contains: query.search, mode: 'insensitive' } } },
      ];
    }
    if (query.paymentStatus === 'PARTIALLY_PAID') {
      where.id = { in: await this.partlyPaidIds(where) };
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const totalPromise = this.prisma.salesOrder.count({ where });
    return this.prisma.salesOrder
      .findMany({ relationLoadStrategy: 'join',
        where,
        include: {
          client: { select: { name: true, phone: true } },
          items: true,
          invoices: { where: { deletedAt: null }, select: { id: true, number: true, status: true, total: true, paidAmount: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      })
      .then(async (items) => {
        const { refunded, waiting } = await this.refundsByOrder(items);
        return {
          items: items.map((o) => {
            const refundState = this.refundInfo(o.total, refunded[o.id] ?? 0);
            return {
              ...o,
              ...this.moneyInfo(o, refundState.refundedTotal),
              ...this.cancelInfo(o, refundState.fullyRefunded, waiting.has(o.id)),
              ...this.openInvoiceInfo(o),
              ...refundState,
              // What the tab currently holds, so the list can show a running
              // count beside a total that is still moving. Sub-items ship
              // with their bundle and are not lines the counter added.
              itemCount: (o.items ?? []).filter((i) => !i.parentItemId).length,
            };
          }),
          total: await totalPromise,
          page,
          pageSize,
        };
      });
  }

  async findOne(id: string) {
    const so = await this.prisma.salesOrder.findFirst({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        client: { include: { addresses: true } },
        warehouse: true,
        quotation: { select: { id: true, number: true } },
        // Top-level lines only, each carrying its bundle components — otherwise
        // sub-items would also appear as loose lines in the order view.
        items: {
          where: { parentItemId: null },
          include: {
            product: {
              select: { sku: true, name: true, trackSerials: true, requireSerialOnSale: true, isService: true, costPrice: true, salePrice: true },
            },
            subItems: {
              orderBy: { id: 'asc' },
              // costPrice comes along because a bundle's cost is the sum of its
              // components' -- the header itself has no product to cost.
              include: {
                product: { select: { sku: true, name: true, trackSerials: true, requireSerialOnSale: true, isService: true, costPrice: true } },
              },
            },
          },
        },
        invoices: { where: { deletedAt: null }, select: { id: true, number: true, status: true, total: true, paidAmount: true } },
        serviceJobs: { select: { id: true, number: true, status: true, type: true } },
        createdBy: { select: { name: true } },
      },
    });
    if (!so) throw new NotFoundException('Sales order not found');
    // Non-rejected refunds against this order's invoices, so the UI can show
    // refunded quantities per item and the order's net-after-refunds total.
    const refundWhere = { deletedAt: null, status: 'COMPLETED' as const, invoice: { salesOrderId: id } };
    const [returnedItems, refundsAgg, assignedUnits, waitingRefunds] = await Promise.all([
      this.prisma.returnItem.groupBy({
        by: ['productId', 'description'],
        where: { refund: refundWhere },
        _sum: { quantity: true },
      }),
      this.prisma.refund.aggregate({ where: refundWhere, _sum: { totalAmount: true } }),
      // Which physical units went out on this order, so the view can show what
      // is recorded and what is still owed a serial.
      this.prisma.productUnit.findMany({
        where: { salesOrderId: id },
        select: { productId: true, serialNumber: true },
        orderBy: { serialNumber: 'asc' },
      }),
      this.prisma.refund.count({
        where: { deletedAt: null, status: { in: ['PENDING', 'APPROVED'] }, invoice: { salesOrderId: id } },
      }),
    ]);

    const serialsByProduct: Record<string, string[]> = {};
    for (const unit of assignedUnits) {
      (serialsByProduct[unit.productId] ??= []).push(unit.serialNumber);
    }

    const refundState = this.refundInfo(so.total, round2(Number(refundsAgg._sum.totalAmount ?? 0)));

    return {
      ...so,
      ...this.moneyInfo(so, refundState.refundedTotal),
      ...this.cancelInfo(so, refundState.fullyRefunded, waitingRefunds > 0),
      ...this.openInvoiceInfo(so),
      // Sent back with an edit, so that one made from an old screen is refused.
      version: orderVersion(so),
      refundedByProduct: Object.fromEntries(
        // Custom items have no product id, so they are keyed by name.
        returnedItems.map((r) => [r.productId ?? `custom:${r.description}`, r._sum.quantity ?? 0]),
      ),
      ...refundState,
      profit: calcOrderProfit(so),
      serialsByProduct,
      // An invoice is a snapshot, so it can end up describing a sale the order
      // no longer describes. The dashboard is built from invoices, so when
      // these disagree the reports are wrong and nothing else says so.
      ...invoiceAgreement(so),
    };
  }

  /**
   * Record which units went out on an order that is already confirmed.
   *
   * Stock left the shelf at confirmation, so this deliberately moves no
   * quantity -- it fills in the units that should have been named at the time.
   * Before serials were enforced at confirm, an order could go out without
   * them, leaving the shelf count and the recorded units disagreeing and no
   * answer to "which one did this customer get". This is how that is repaired,
   * and marking the unit sold is what brings the two counts back together.
   */
  async assignSerials(
    userId: string,
    id: string,
    assignments: { productId: string; serialNumbers: string[] }[],
  ) {
    const so = await this.prisma.salesOrder.findFirst({
      where: { id },
      include: { items: { select: { id: true, parentItemId: true, productId: true, quantity: true, isComposite: true } } },
    });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status === 'PENDING')
      throw new BadRequestException('This order has not been confirmed yet — assign its serials when confirming it.');
    if (so.status === 'CANCELLED')
      throw new BadRequestException('This order was cancelled, so nothing left the shelf against it.');

    const ordered = new Map<string, number>();
    for (const item of withPieceQuantities(so.items)) {
      if (!item.productId || item.isComposite) continue;
      ordered.set(item.productId, (ordered.get(item.productId) ?? 0) + item.quantity);
    }

    await this.prisma.$transaction(async (tx) => {
      for (const assignment of assignments) {
        const serials = [...new Set(assignment.serialNumbers.map((s) => s.trim()).filter(Boolean))];
        if (!serials.length) continue;

        const quantity = ordered.get(assignment.productId);
        if (quantity === undefined)
          throw new BadRequestException('That product is not on this order.');

        const already = await tx.productUnit.count({
          where: { salesOrderId: id, productId: assignment.productId },
        });
        if (already + serials.length > quantity) {
          throw new BadRequestException(
            `This order is for ${quantity} of that product and ${already} ${already === 1 ? 'is' : 'are'} already recorded, ` +
              `so ${quantity - already} more can be assigned — ${serials.length} were given.`,
          );
        }

        const units = await tx.productUnit.findMany({
          where: { serialNumber: { in: serials }, productId: assignment.productId, status: 'IN_STOCK' },
          select: { id: true, serialNumber: true },
        });
        if (units.length !== serials.length) {
          const found = new Set(units.map((u) => u.serialNumber));
          const missing = serials.filter((s) => !found.has(s));
          throw new BadRequestException(
            `Not in stock for this product: ${missing.join(', ')}. ` +
              `A serial already sold, returned or belonging to another product cannot be assigned here.`,
          );
        }

        await tx.productUnit.updateMany({
          where: { id: { in: units.map((u) => u.id) } },
          data: { status: 'SOLD', salesOrderId: id },
        });
      }
      const invoice = await tx.invoice.findFirst({
        where: { salesOrderId: id, deletedAt: null, status: { not: 'CANCELLED' } },
        orderBy: { createdAt: 'asc' },
      });
      if (invoice) await this.invoices.linkOrderSerials(tx, invoice);
    });

    await this.audit.log(userId, 'ASSIGN_SERIALS', 'SalesOrder', id, { number: so.number, assignments });
    return this.findOne(id);
  }

  /**
   * Builds order lines.
   *
   * The product's sale price is the default, but a line may override it — both
   * downwards and upwards, so an item can be marked up above list price for a
   * particular order. An omitted `unitPrice` falls back to the product's
   * current sale price; a negative one is rejected. Line discounts then apply
   * on top of whatever unit price the line ended up with.
   */
  private async buildItems(items: any[]) {
    const built = await buildCompositeItems(this.prisma, items);
    // Lines come back in the order given. Only a custom line keeps its own cost.
    return built.map((line, i) => ({
      ...line,
      description: isCustomLine(items[i]) ? items[i].description.trim() : line.description,
      costPrice: isCustomLine(items[i]) ? (items[i].costPrice ?? null) : null,
    }));
  }

  /** QR codes are valid for a day; reprinting the receipt mints a fresh one. */
  private static readonly PICKUP_TOKEN_HOURS = 24;

  /**
   * A UUID is 16 bytes; its canonical text form wastes 14 characters on dashes
   * and hex expansion. Base64url puts it in 22.
   */
  private static uuidToB64(uuid: string): string {
    return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
  }

  private static b64ToUuid(b64: string): string | null {
    const hex = Buffer.from(b64, 'base64url').toString('hex');
    if (hex.length !== 32) return null;
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  /** The order's own random pickup code and its client id, which is never printed: no server secret to set up. */
  private async pickupKey(orderId: string) {
    return this.prisma.salesOrder.findFirst({ where: { id: orderId }, select: { pickupCode: true, clientId: true } });
  }

  /**
   * Truncated HMAC-SHA256 over the token body. 16 bytes is 128 bits of
   * authentication and keeps the whole token near 50 characters — payload size
   * drives QR module count, so a compact token is what lets the printed code be
   * small enough for a receipt and still scan.
   */
  private static sign(body: string, key: { pickupCode: string | null; clientId: string | null }): string {
    return createHmac('sha256', `${key.pickupCode}:${key.clientId}`).update(body).digest().subarray(0, 16).toString('base64url');
  }

  /** Mint the signed token that goes inside the receipt's QR code. */
  async issuePickupToken(orderId: string): Promise<{ token: string; expiresAt: Date }> {
    const key = await this.pickupKey(orderId);
    if (!key) throw new NotFoundException('Sales order not found');
    if (!key.pickupCode) throw new BadRequestException('This order has no pickup code');
    const expiresAt = new Date(Date.now() + SalesOrdersService.PICKUP_TOKEN_HOURS * 3600 * 1000);
    const expMinutes = Math.floor(expiresAt.getTime() / 60000);
    const body = `${SalesOrdersService.uuidToB64(orderId)}.${expMinutes.toString(36)}`;
    return { token: `${body}.${SalesOrdersService.sign(body, key)}`, expiresAt };
  }

  /**
   * Verify a scanned QR. Never throws for a bad code — the scanner screen has to
   * explain *why* it failed, and "expired yesterday" is a very different
   * conversation with a customer than "this is not our QR".
   */
  async verifyPickupToken(token: string) {
    const invalid = { valid: false as const, reason: 'INVALID', message: 'This QR code was not issued by this system' };

    const parts = token.trim().split('.');
    // A token of the wrong shape (a JWT, say) fails here before any crypto runs,
    // so a login token can never be mistaken for a pickup code.
    if (parts.length !== 3 || parts[0].length !== 22 || parts[2].length !== 22) return invalid;

    const [idPart, expPart, sig] = parts;
    const orderId = SalesOrdersService.b64ToUuid(idPart);
    if (!orderId) return invalid;
    // The key is the order's own, so the order is looked up before the signature can be checked.
    const gone = { valid: false as const, reason: 'NOT_FOUND', message: 'The order on this QR no longer exists' };
    const key = await this.pickupKey(orderId);
    if (!key) return gone;
    if (!key.pickupCode) return invalid;
    const expected = SalesOrdersService.sign(`${idPart}.${expPart}`, key);
    // Constant-time: a fast-exit compare leaks how much of a forged signature
    // was right, which is enough to rebuild one byte at a time.
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return invalid;

    const expMinutes = parseInt(expPart, 36);
    if (!Number.isFinite(expMinutes)) return invalid;
    if (Date.now() > expMinutes * 60000) {
      return { valid: false as const, reason: 'EXPIRED', message: 'This QR code has expired' };
    }

    const order = await this.findOne(orderId).catch(() => null);
    if (!order) return gone;

    const { refunded } = await this.refundsByOrder([order]);
    const blocked = this.pickupBlock(order, refunded[order.id] ?? 0);

    return {
      valid: true as const,
      issuedFor: order.id,
      expiresAt: new Date(expMinutes * 60000),
      claimable: blocked === null,
      reason: blocked,
      order,
    };
  }

  /** Why goods cannot be handed over against this order, or null when they can. */
  private pickupBlock(order: { claimedAt: Date | null; status: string; total: any }, refundedTotal: number): string | null {
    if (order.claimedAt) return 'Already collected';
    if (order.status === 'CANCELLED') return 'Order was cancelled';
    if (order.status === 'PENDING') return 'Order is not confirmed yet';
    if (order.status === 'DELIVERED') return 'Order was already delivered';
    if (this.refundInfo(order.total, refundedTotal).fullyRefunded) return 'Order was refunded';
    return null;
  }

  /** Release goods against a scanned QR rather than a typed code. */
  async claimByToken(userId: string, token: string, notes?: string) {
    const check = await this.verifyPickupToken(token);
    if (!check.valid) throw new BadRequestException(check.message);
    if (!check.claimable) throw new BadRequestException(check.reason!);
    return this.claim(userId, (check.order as any).pickupCode, notes);
  }

  /**
   * Find an order from the code on a customer's receipt. Returns a `claimable`
   * verdict rather than throwing, so the counter screen can explain why.
   */
  async findByPickupCode(code: string) {
    const order = await this.prisma.salesOrder.findFirst({
      relationLoadStrategy: 'join',
      where: { pickupCode: code.trim().toUpperCase() },
      include: {
        client: { select: { id: true, name: true, phone: true } },
        warehouse: { select: { name: true } },
        claimedBy: { select: { name: true } },
        invoices: { where: { deletedAt: null } },
        items: {
          where: { parentItemId: null },
          include: {
            product: { select: { sku: true, name: true } },
            subItems: { include: { product: { select: { sku: true, name: true } } } },
          },
        },
      },
    });
    if (!order) throw new NotFoundException('No order matches this code');

    const { refunded } = await this.refundsByOrder([order]);
    const money = this.moneyInfo(order, refunded[order.id] ?? 0);
    const reason = this.pickupBlock(order, refunded[order.id] ?? 0);

    return { ...order, ...money, claimable: reason === null, reason };
  }

  /**
   * Hand the goods over. The re-check inside the transaction is what actually
   * prevents one receipt being used twice — two staff could load the same code
   * simultaneously and both see it as claimable.
   */
  async claim(userId: string, code: string, notes?: string) {
    const normalised = code.trim().toUpperCase();
    const done = await this.prisma.$transaction(async (tx) => {
      const order = await tx.salesOrder.findFirst({ where: { pickupCode: normalised }, include: { invoices: true } });
      if (!order) throw new NotFoundException('No order matches this code');
      if (order.claimedAt) throw new BadRequestException('This receipt was already collected');
      const { refunded } = await this.refundsByOrder([order], tx);
      const blocked = this.pickupBlock(order, refunded[order.id] ?? 0);
      if (blocked) throw new BadRequestException(blocked);

      const claimedAt = new Date();
      const claimed = await tx.salesOrder.updateMany({
        where: { id: order.id, claimedAt: null, status: { notIn: ['CANCELLED', 'PENDING', 'DELIVERED'] } },
        data: { claimedAt, claimedById: userId, claimNotes: notes },
      });
      if (!claimed.count) throw new BadRequestException('This receipt was already collected');
      return { id: order.id, number: order.number, claimedAt };
    });
    // After the transaction: written inside it, the record waited for the only connection and was lost.
    await this.audit.log(userId, 'CLAIM', 'SalesOrder', done.id, { number: done.number, pickupCode: normalised });
    return { success: true, number: done.number, claimedAt: done.claimedAt };
  }


  async create(userId: string, dto: SalesOrderDto, role: string) {
    assertCustomLines(dto.items, role);
    // Credit limit warning check
    const client = await this.prisma.client.findUnique({ where: { id: dto.clientId } });
    if (!client) throw new NotFoundException('Client not found');

    let warehouseId = dto.warehouseId;
    if (!warehouseId) {
      const warehouses = await this.prisma.warehouse.findMany({ select: { id: true } });
      if (warehouses.length === 1) {
        warehouseId = warehouses[0].id;
      } else if (warehouses.length > 1) {
        throw new BadRequestException('Please select a warehouse');
      }
    }

    const built = await this.buildItems(dto.items);
    const totals = calcDocTotals(
      built.map((b) => b._totals),
      dto.discountType,
      dto.discountValue,
      dto.shippingFee ?? 0,
    );
    const number = await this.numbering.next('SALES_ORDER');
    const so = await this.prisma.$transaction(async (tx) => {
      const pickupCode = await generatePickupCode(tx);
      const created = await tx.salesOrder.create({
        data: {
          number,
          pickupCode,
          clientId: dto.clientId,
          warehouseId,
          status: 'PENDING',
          discountType: dto.discountType ?? null,
          discountValue: dto.discountValue ?? 0,
          shippingFee: dto.shippingFee ?? 0,
          notes: dto.notes,
          showSubItemsOnInvoice: dto.showSubItemsOnInvoice ?? false,
          // Raised as a running tab. Nothing else about the order changes —
          // see the column's own note in schema.prisma.
          isOpenInvoice: dto.isOpenInvoice ?? false,
          ...totals,
          createdById: userId,
          items: { create: built.map(({ _totals, _subItems, ...item }) => item) },
        },
        include: { items: true },
      });
      await writeSubItems(tx.salesOrderItem, 'salesOrderId', created.id, built);
      return created;
    });
    await this.audit.log(userId, 'CREATE', 'SalesOrder', so.id, { number });
    return so;
  }

  async update(userId: string, id: string, dto: UpdateSalesOrderDto, role: string) {
    const existing = await this.prisma.salesOrder.findFirst({ where: { id } });
    if (!existing) throw new NotFoundException('Sales order not found');
    if (existing.status !== 'PENDING')
      throw new BadRequestException(
        existing.isOpenInvoice
          ? 'This open invoice has been confirmed and is now locked — create a refund or a new order instead'
          : 'Only pending orders can be edited (cancel and recreate otherwise)',
      );

    let built: any[] | undefined;
    let itemsData = undefined as any;
    if (dto.items) {
      const current = await this.prisma.salesOrderItem.findMany({ where: { salesOrderId: id, parentItemId: null } });
      assertCustomLines(dto.items, role, current);
      built = await this.buildItems(dto.items);
      // `deleteMany: {}` clears sub-items too — they cascade from their parent
      // and are rewritten below from the incoming payload.
      itemsData = { deleteMany: {}, create: built.map(({ _totals, _subItems, ...item }) => item) };
    }
    const { so, reissued } = await this.prisma.$transaction(async (tx) => {
      // Another edit or a confirm of this order waits until this one is saved.
      await this.invoices.lockOrder(tx, id);
      const now = (await tx.salesOrder.findFirst({ where: { id }, include: { items: true } }))!;
      if (now.status !== 'PENDING') throw new ConflictException(ORDER_CHANGED);
      if (dto.version && dto.version !== orderVersion(now)) throw new ConflictException(ORDER_CHANGED);

      let totals = {};
      if (built) {
        // Null removes the discount; leaving it out keeps the one already there.
        const discountType = dto.discountType === undefined ? (now.discountType as any) : dto.discountType;
        const discountValue = discountType ? (dto.discountValue ?? Number(now.discountValue)) : 0;
        totals = calcDocTotals(
          built.map((b) => b._totals),
          discountType,
          discountValue,
          dto.shippingFee ?? Number(now.shippingFee),
        );
      }
      const newTotal = (totals as { total?: number }).total;
      if (newTotal !== undefined) {
        const paid = await tx.invoice.aggregate({
          where: { salesOrderId: id, deletedAt: null, status: { not: 'CANCELLED' } },
          _sum: { paidAmount: true },
        });
        const received = round2(Number(paid._sum.paidAmount ?? 0));
        if (newTotal < received - 0.01) {
          throw new BadRequestException(
            `The customer has already paid ${received.toFixed(2)} on this order, so its total cannot go below that`,
          );
        }
      }
      const updated = await tx.salesOrder.update({
        where: { id },
        data: {
          clientId: dto.clientId,
          warehouseId: dto.warehouseId,
          discountType: dto.discountType,
          discountValue: dto.discountType === null ? 0 : dto.discountValue,
          shippingFee: dto.shippingFee,
          notes: dto.notes,
          ...(dto.showSubItemsOnInvoice === undefined ? {} : { showSubItemsOnInvoice: dto.showSubItemsOnInvoice }),
          ...(dto.isOpenInvoice === undefined ? {} : { isOpenInvoice: Boolean(dto.isOpenInvoice) }),
          ...totals,
          ...(itemsData ? { items: itemsData } : {}),
        },
        include: { items: true },
      });
      if (built) await writeSubItems(tx.salesOrderItem, 'salesOrderId', id, built);
      // An invoice is a snapshot of the order as it stood when raised. Editing the
      // order after one exists leaves the two describing different sales, and the
      // dashboard reads invoices, so it keeps reporting the sale that no longer
      // exists. Replacing the invoice is what makes the change real everywhere,
      // and in the same step: the order must not change if that cannot be done.
      return { so: updated, reissued: built ? await this.reissueIn(tx, userId, id) : null };
    });
    await this.audit.log(userId, 'UPDATE', 'SalesOrder', id);
    if (reissued) await this.logReissue(userId, id, reissued);
    return so;
  }

  /**
   * Open a pending order as a tab, or close it back to an ordinary order.
   *
   * Separate from `update()` because it is the one change worth making
   * without touching the lines — the counter decides mid-sale that the
   * customer is still shopping, or that they are not after all. Confirming is
   * what finishes a tab; this only decides whether it is one.
   */
  async setOpenInvoice(userId: string, id: string, isOpenInvoice: boolean) {
    const so = await this.prisma.salesOrder.findFirst({ where: { id }, select: { id: true, number: true, status: true } });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status !== 'PENDING')
      throw new BadRequestException(`A ${so.status.toLowerCase()} order is already closed — only a pending order can be an open invoice`);

    await this.prisma.salesOrder.update({ where: { id }, data: { isOpenInvoice } });
    await this.audit.log(userId, isOpenInvoice ? 'OPEN_INVOICE' : 'CLOSE_INVOICE', 'SalesOrder', id, { number: so.number });
    return this.findOne(id);
  }

  /**
   * Re-issue an order's invoice on request.
   *
   * Editing an order re-issues automatically, but only a PENDING order can be
   * edited — so an order changed before that rule existed, or one whose invoice
   * drifted for any other reason, has no way to put itself right. This is that
   * way, and it is deliberately explicit: rewriting an issued invoice is the
   * operator's call, not something to do behind them.
   */
  async reissueInvoice(userId: string, id: string) {
    const so = await this.prisma.salesOrder.findFirst({
      where: { id },
      include: { invoices: { where: { deletedAt: null }, select: { status: true, total: true, paidAmount: true } } },
    });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status === 'CANCELLED')
      throw new BadRequestException('This order was cancelled — its invoices belong to the cancellation, not to a new sale.');
    if (!so.invoices.some((i) => i.status !== 'CANCELLED'))
      throw new BadRequestException('This order has no active invoice to replace.');

    const reissued = await this.prisma.$transaction((tx) => this.reissueIn(tx, userId, id));
    if (reissued) await this.logReissue(userId, id, reissued);
    return this.findOne(id);
  }

  /**
   * Replace an edited order's invoices with one that matches what it now says.
   *
   * The old invoices are cancelled rather than deleted: they were issued, a
   * customer may hold a copy, and the trail of what was billed and then
   * replaced is worth more than a tidy table. Their payments move across to the
   * new invoice, so the money already taken still counts against the order.
   *
   * Deposit invoices are folded into the replacement along with the rest. The
   * result stays coherent -- the customer owes the new total and has paid
   * whatever they have paid -- though it does collapse a staged billing plan
   * into a single invoice, which is the honest limit of doing this
   * automatically.
   */
  private async reissueIn(tx: Prisma.TransactionClient, userId: string, salesOrderId: string) {
    await this.invoices.lockOrder(tx, salesOrderId);
    const active = await tx.invoice.findMany({
      where: { salesOrderId, deletedAt: null, status: { not: 'CANCELLED' } },
      select: { id: true, number: true },
    });
    if (!active.length) return null;
    const ids = active.map((i) => i.id);

    // A refund stays with the invoice it was raised on, so a replacement would
    // show nothing returned and let the same goods be refunded again.
    const refunds = await tx.refund.count({
      where: { invoiceId: { in: ids }, deletedAt: null, status: { not: 'REJECTED' } },
    });
    if (refunds) throw new BadRequestException('This order has a refund, so its invoice cannot be replaced');

    const payments = await tx.payment.findMany({
      where: { invoiceId: { in: ids }, deletedAt: null },
      select: { id: true },
    });

    // Cancel first: fromSalesOrder measures what is already invoiced and would
    // otherwise raise the replacement for nothing.
    await tx.invoice.updateMany({ where: { id: { in: ids } }, data: { status: 'CANCELLED' } });
    const replacement = await this.invoices.fromSalesOrderIn(tx, userId, salesOrderId, {});

    // The units were sold when they were sold: they move across with their warranty dates.
    await tx.productUnit.updateMany({ where: { invoiceId: { in: ids } }, data: { invoiceId: replacement.id } });
    if (payments.length) {
      await tx.payment.updateMany({
        where: { id: { in: payments.map((p) => p.id) } },
        data: { invoiceId: replacement.id },
      });
    }
    for (const invoice of active) await this.invoices.refreshPaymentStatus(tx, invoice.id);
    await this.invoices.refreshPaymentStatus(tx, replacement.id);

    return { replaced: active.map((i) => i.number), replacement, paymentsMoved: payments.length };
  }

  private async logReissue(
    userId: string,
    salesOrderId: string,
    done: { replaced: string[]; replacement: { id: string; number: string; total: any }; paymentsMoved: number },
  ) {
    await this.invoices.logCreated(userId, done.replacement);
    await this.audit.log(userId, 'REISSUE_INVOICE', 'SalesOrder', salesOrderId, {
      replaced: done.replaced,
      replacement: done.replacement.number,
      paymentsMoved: done.paymentsMoved,
    });
  }

  /**
   * Confirm order: deducts stock for each line and optionally marks serial numbers as SOLD.
   * serialAssignments: [{ productId, serialNumbers: string[] }]
   */
  async confirm(userId: string, id: string, serialAssignments?: { productId: string; serialNumbers: string[] }[]) {
    const so = await this.prisma.salesOrder.findFirst({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        items: {
          include: {
            product: {
              select: { name: true, isService: true, trackSerials: true, requireSerialOnSale: true },
            },
          },
        },
        client: true,
      },
    });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status !== 'PENDING') throw new BadRequestException(`Order is already ${so.status}`);
    // An open invoice with nothing on it is a tab that was started and never
    // used. Confirming it would move no stock, raise a nil invoice and lock an
    // empty order out of ever being edited again.
    if (so.isOpenInvoice && so.items.filter((i) => !i.parentItemId).length === 0)
      throw new BadRequestException('This open invoice has no items yet — add something to it before closing it.');

    // Refuse before any stock moves. Confirming deducts the quantity whether or
    // not serials were supplied, so an order waved through here leaves the
    // shelf count disagreeing with the units recorded against it, and nobody
    // able to say afterwards which unit the customer actually received.
    const stray = straySerials(so.items, serialAssignments);
    if (stray) throw new BadRequestException(stray);
    const mismatches = serialMismatches(so.items, serialAssignments);
    if (mismatches.length) throw new BadRequestException(describeSerialMismatches(mismatches));

    // Credit limit check (warning enforced server-side)
    if (Number(so.client.creditLimit) > 0) {
      const open = await this.prisma.invoice.findMany({
        where: { clientId: so.clientId, type: 'SALE', deletedAt: null, status: { notIn: ['CANCELLED', 'PAID'] } },
        select: { id: true, total: true, paidAmount: true },
      });
      // What a completed refund took back is no longer owed.
      const returned = await completedRefunds(this.prisma, open.map((i) => i.id));
      const balance = round2(
        open.reduce((sum, i) => sum + Math.max(0, Number(i.total) - (returned.get(i.id) ?? 0) - Number(i.paidAmount)), 0),
      );
      if (balance + Number(so.total) > Number(so.client.creditLimit)) {
        throw new BadRequestException(
          `Credit limit exceeded: outstanding ${balance.toFixed(2)} + order ${Number(so.total).toFixed(2)} > limit ${Number(so.client.creditLimit).toFixed(2)}`,
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // Claim the order before anything moves. The status check above can pass
      // for two requests at once; this update matches for only one of them.
      const claimed = await tx.salesOrder.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'CONFIRMED' } });
      if (!claimed.count) throw new BadRequestException('Order is already confirmed or cancelled');
      // Stock moves for the lines read above, so they must still be the order's lines.
      const now = (await tx.salesOrder.findFirst({ where: { id }, include: { items: true } }))!;
      if (orderVersion(now) !== orderVersion(so)) throw new ConflictException(ORDER_CHANGED);
      for (const item of withPieceQuantities(so.items)) {
        // Bundle headers hold no product of their own — their components do,
        // and each component is a real catalogue item, so it draws stock just
        // like a top-level line.
        if (!item.productId || item.isComposite) continue;
        if (item.product?.isService) continue; // services carry no stock
        await this.stock.adjustStock(tx, {
          productId: item.productId,
          warehouseId: so.warehouseId,
          delta: -item.quantity,
          type: 'OUT',
          userId,
          reason: `Sales order ${so.number} confirmed`,
          refType: 'SalesOrder',
          refId: so.id,
        });
      }
      if (serialAssignments?.length) {
        for (const a of serialAssignments) {
          const units = await tx.productUnit.findMany({
            where: { serialNumber: { in: a.serialNumbers }, productId: a.productId, status: 'IN_STOCK' },
          });
          if (units.length !== a.serialNumbers.length) {
            throw new BadRequestException(`Some serial numbers for product #${a.productId} are not in stock`);
          }
          await tx.productUnit.updateMany({
            where: { id: { in: units.map((u) => u.id) } },
            data: { status: 'SOLD', salesOrderId: so.id },
          });
        }
      }
    });
    await this.audit.log(userId, 'CONFIRM', 'SalesOrder', id, { number: so.number });
    await this.autoInvoice(userId, id, so.number);
    return this.findOne(id);
  }

  /**
   * Raise the order's invoice at confirmation.
   *
   * Invoices are this app's ledger. A client's balance, paid and remaining, the
   * dashboard's receivables and the credit-limit check above are every one of
   * them summed from invoices, and a sales order on its own contributes to none
   * of it. Without this, a customer could be confirmed, picked and delivered
   * while every screen still showed them owing nothing, and the balance would
   * only appear when someone took a payment — because `pay()` generates the
   * missing invoice on its way past. Confirming is the moment the sale becomes
   * real: the stock has just left the shelf, so that is where the ledger entry
   * belongs.
   *
   * Only when the order has no invoice of its own yet. An order already
   * deposit-invoiced while it was PENDING has a ledger entry, and billing the
   * full amount on top of that deposit would charge the customer twice; those
   * are still finished off through the explicit "create invoice" route.
   *
   * Raised after the confirm transaction commits, since the invoice is written
   * through its own service and its own transaction, and deliberately kept off
   * the confirm's failure path: the stock has already moved and cannot be
   * un-moved from here, so a refused invoice must not take the confirmation
   * down with it. The order simply reads as uninvoiced and can be invoiced by
   * hand — which is exactly where every order stood before this existed.
   */
  private async autoInvoice(userId: string, id: string, number: string) {
    try {
      await this.ensureInvoice(userId, id);
    } catch (err) {
      this.logger.error(
        `Order ${number} was confirmed but its invoice could not be raised — invoice it by hand: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  async deliver(userId: string, id: string, deliveries: { itemId: string; quantity: number }[]) {
    const so = await this.prisma.salesOrder.findFirst({ relationLoadStrategy: 'join', where: { id }, include: { items: true } });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status !== 'CONFIRMED' && so.status !== 'PARTIALLY_DELIVERED')
      throw new BadRequestException('Order must be confirmed before delivery');
    if (!deliveries.length || deliveries.some((d) => !Number.isInteger(d.quantity) || d.quantity < 1))
      throw new BadRequestException('Enter a whole quantity of 1 or more to deliver');
    // An item listed twice is one delivery of the sum, checked against what was ordered.
    const sending = new Map<string, number>();
    for (const d of deliveries) sending.set(d.itemId, (sending.get(d.itemId) ?? 0) + d.quantity);

    await this.prisma.$transaction(async (tx) => {
      // Updating the order row takes its lock, so a second delivery waits here
      // and then measures against what the first one already shipped.
      const locked = await tx.salesOrder.updateMany({
        where: { id, status: { in: ['CONFIRMED', 'PARTIALLY_DELIVERED'] } },
        data: { status: 'PARTIALLY_DELIVERED' },
      });
      if (!locked.count) throw new BadRequestException('Order must be confirmed before delivery');
      const items = await tx.salesOrderItem.findMany({ where: { salesOrderId: id } });
      for (const [itemId, quantity] of sending) {
        const item = items.find((i) => i.id === itemId);
        if (!item) throw new BadRequestException(`Item ${itemId} not on this order`);
        if (item.deliveredQty + quantity > Number(item.quantity))
          throw new BadRequestException(`Delivery exceeds ordered quantity for item ${itemId}`);
        await tx.salesOrderItem.update({
          where: { id: itemId },
          data: { deliveredQty: { increment: quantity } },
        });
      }
      const updated = await tx.salesOrderItem.findMany({ where: { salesOrderId: id } });
      // Sub-items are shipped as part of their bundle, so they are not tracked
      // for delivery in their own right.
      const allDelivered = updated
        .filter((i) => !i.parentItemId)
        .every((i) => i.deliveredQty >= Number(i.quantity));
      await tx.salesOrder.update({
        where: { id },
        data: { status: allDelivered ? 'DELIVERED' : 'PARTIALLY_DELIVERED' },
      });
    });
    await this.audit.log(userId, 'DELIVER', 'SalesOrder', id, { deliveries });
    return this.findOne(id);
  }

  /**
   * Pay a sales order directly. If the order has no invoice yet, a full
   * invoice is generated first; the amount is then applied to the order's
   * unpaid invoices oldest-first.
   */
  async pay(
    userId: string,
    id: string,
    dto: { amount: number; method: PaymentMethod; creditExtra?: number; reference?: string; notes?: string; paymentDate?: string; requestId?: string },
  ) {
    return recordOnce(
      () => this.repeatOfPayment(id, dto),
      () => this.recordPayment(userId, id, dto),
    );
  }

  /** The order as it stands, if this request has already paid it. */
  private async repeatOfPayment(id: string, dto: { amount: number; method: string; requestId?: string }) {
    if (!dto.requestId) return null;
    const recorded = await this.prisma.payment.findMany({
      where: { id: { in: paymentPartIds(dto.requestId) } },
      include: { invoice: { select: { salesOrderId: true } } },
    });
    if (!recorded.length) return null;
    // A part kept as store credit has no invoice of its own.
    const same = recorded.every((p) => p.method === dto.method && (p.toCredit || p.invoice?.salesOrderId === id));
    assertSameRequest(recorded, dto.amount, same);
    return this.findOne(id);
  }

  private async recordPayment(
    userId: string,
    id: string,
    dto: { amount: number; method: PaymentMethod; creditExtra?: number; reference?: string; notes?: string; paymentDate?: string; requestId?: string },
  ) {
    // One transaction for the whole payment: either all of it is recorded or none.
    const done = await this.prisma.$transaction(async (tx) => {
      await this.invoices.lockOrder(tx, id);
      const so = await tx.salesOrder.findFirst({ relationLoadStrategy: 'join',
        where: { id },
        include: { invoices: { where: { deletedAt: null } } },
      });
      if (!so) throw new NotFoundException('Sales order not found');
      if (so.status === 'CANCELLED') throw new BadRequestException('Cannot pay a cancelled order');

      // Measured against the refunded total too: a customer who sent half the
      // order back owes the smaller bill, and must not be taken for the original.
      const { refunded } = await this.refundsByOrder([so], tx);
      const { outstanding } = this.moneyInfo(so, refunded[so.id] ?? 0);
      // What the person confirmed should become the client's store credit.
      const extra = round2(dto.creditExtra ?? 0);
      const toPay = round2(dto.amount - extra);
      if (extra) {
        if (dto.method === 'STORE_CREDIT') throw new BadRequestException('Store credit cannot leave more store credit');
        if (!so.clientId) throw new BadRequestException('A sale with no client cannot leave store credit');
        if (toPay <= 0 || Math.abs(toPay - outstanding) > 0.01) {
          throw new ConflictException(`The balance changed: ${outstanding.toFixed(2)} is owed. Check it, then pay again.`);
        }
      } else if (dto.amount > outstanding + 0.01) {
        throw new BadRequestException(`Payment exceeds outstanding balance (${outstanding.toFixed(2)})`);
      }

      let invoices = so.invoices.filter((i) => i.status !== 'CANCELLED');
      let raised = null as null | { id: string; number: string; total: any };
      if (invoices.length === 0) {
        const invoice = await this.invoices.fromSalesOrderIn(tx, userId, id, {});
        invoices = [invoice];
        raised = invoice;
      }

      // Lock them all before taking any payment number, then read what is owed.
      await tx.invoice.updateMany({
        where: { id: { in: invoices.map((i) => i.id) } },
        data: { paidAmount: { increment: 0 } },
      });
      invoices = await tx.invoice.findMany({
        where: { id: { in: invoices.map((i) => i.id) }, deletedAt: null, status: { not: 'CANCELLED' } },
      });

      // Apply oldest-first across unpaid invoices
      let remaining = toPay;
      const credited = await completedRefunds(tx, invoices.map((i) => i.id));
      const owing = (i: (typeof invoices)[number]) => round2(Number(i.total) - (credited.get(i.id) ?? 0) - Number(i.paidAmount));
      const unpaid = invoices
        .filter((i) => owing(i) > 0.01)
        .sort((a, b) => new Date(a.issueDate).getTime() - new Date(b.issueDate).getTime());
      const room = round2(unpaid.reduce((sum, i) => sum + owing(i), 0));
      if (remaining > room + 0.01)
        throw new BadRequestException(
          `Only ${room.toFixed(2)} can be applied — create an invoice for the remaining balance first`,
        );

      const payments = [] as Awaited<ReturnType<PaymentsService['createIn']>>[];
      for (const inv of unpaid) {
        if (remaining <= 0) break;
        const slice = Math.min(remaining, owing(inv));
        payments.push(
          await this.payments.createIn(tx, userId, {
            id: dto.requestId && paymentPartId(dto.requestId, payments.length),
            direction: 'INCOMING',
            invoiceId: inv.id,
            clientId: so.clientId,
            method: dto.method,
            amount: slice,
            paymentDate: dto.paymentDate,
            reference: dto.reference,
            notes: dto.notes ?? `Payment on order ${so.number}`,
          }),
        );
        remaining = round2(remaining - slice);
      }
      if (extra) {
        payments.push(
          await this.payments.createIn(tx, userId, {
            id: dto.requestId && paymentPartId(dto.requestId, payments.length),
            direction: 'INCOMING',
            clientId: so.clientId,
            method: dto.method,
            amount: extra,
            paymentDate: dto.paymentDate,
            reference: dto.reference,
            notes: `Paid over order ${so.number}, kept as store credit`,
            creditSource: 'OVERPAYMENT',
            salesOrderId: id,
          }),
        );
      }
      return { number: so.number, raised, payments };
    });

    if (done.raised) await this.invoices.logCreated(userId, done.raised);
    for (const payment of done.payments) await this.payments.logCreated(userId, payment);
    await this.audit.log(userId, 'PAY', 'SalesOrder', id, { number: done.number, amount: dto.amount });
    return this.findOne(id);
  }

  /** Returns the order's active invoice id, generating the full invoice when none exists. */
  async ensureInvoice(userId: string, id: string): Promise<string> {
    const so = await this.prisma.salesOrder.findFirst({ where: { id }, select: { status: true } });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status === 'CANCELLED') throw new BadRequestException('Order is cancelled');
    const { invoice, created } = await this.prisma.$transaction((tx) => this.invoices.ensureForOrderIn(tx, userId, id));
    if (created) await this.invoices.logCreated(userId, invoice);
    return invoice.id;
  }

  /**
   * The invoice to print. Printing is reading, so one is raised here only for
   * someone who may bill, on an order that has been confirmed.
   */
  async invoiceToPrint(userId: string, id: string, mayBill: boolean): Promise<string> {
    const so = await this.prisma.salesOrder.findFirst({
      where: { id },
      select: {
        status: true,
        invoices: { where: { deletedAt: null, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' }, take: 1, select: { id: true } },
      },
    });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.invoices[0]) return so.invoices[0].id;
    if (!mayBill || so.status === 'PENDING') throw new BadRequestException('This order has no invoice yet');
    return this.ensureInvoice(userId, id);
  }

  /**
   * Close the order out when refunds have given back the last of it.
   *
   * Called once a refund completes. A fully refunded order is finished — the
   * goods are back on the shelf and the money has gone home — but nothing in its
   * own status says so, so it would otherwise sit in the list reading DELIVERED
   * for a sale that no longer exists, still offering to be delivered, paid and
   * refunded again. Cancelling is what actually closes it: `cancel()` voids the
   * invoices and, seeing the order is fully refunded, leaves the stock and the
   * serial units exactly where the refund put them.
   *
   * Does nothing and says nothing when the order is not fully refunded, so the
   * refund flow can call it on every completion without first working out
   * whether this was the last one.
   */
  async cancelIfFullyRefunded(userId: string, id: string) {
    const so = await this.prisma.salesOrder.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, status: true, total: true, invoices: { select: { id: true } } },
    });
    if (!so || so.status === 'CANCELLED') return null;
    const { refunded } = await this.refundsByOrder([so]);
    if (!this.refundInfo(so.total, refunded[so.id] ?? 0).fullyRefunded) return null;
    return this.cancel(userId, id);
  }

  async cancel(userId: string, id: string) {
    const so = await this.prisma.salesOrder.findFirst({ relationLoadStrategy: 'join',
      where: { id },
      include: { invoices: true },
    });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.status === 'CANCELLED') throw new BadRequestException('Order already cancelled');
    const activeInvoices = so.invoices.filter((inv) => inv.status !== 'CANCELLED' && !inv.deletedAt);
    const { refunded, waiting } = await this.refundsByOrder([so]);
    const refundWaiting = 'This order has a refund waiting — approve or reject it first';
    if (waiting.has(so.id)) throw new BadRequestException(refundWaiting);
    const { fullyRefunded } = this.refundInfo(so.total, refunded[so.id] ?? 0);
    // A fully refunded order has already been unwound by the refund flow, which
    // is exactly what the three guards below would otherwise send the operator
    // off to do. All that is left is to close the order out.
    if (!fullyRefunded) {
      if (so.status === 'DELIVERED')
        throw new BadRequestException('Delivered orders cannot be cancelled — create a refund instead');
      // Collected via the pickup QR: the goods are physically gone even though the
      // status is still CONFIRMED, so restoring stock here would invent inventory.
      if (so.claimedAt)
        throw new BadRequestException('Order was already collected — create a refund instead');
      if (activeInvoices.some((inv) => Number(inv.paidAmount) > 0))
        throw new BadRequestException('Order has paid invoices — refund the payments first');
    }

    // The refund already put the goods back and settled every unit it listed,
    // so a fully refunded order restores nothing here — doing it twice would
    // invent a second copy of the stock and revive units written off as damaged.
    const restoreStock = so.status !== 'PENDING' && !fullyRefunded;
    await this.prisma.$transaction(async (tx) => {
      // Only from the state the checks above were made on: a second cancel, a
      // delivery or a pickup that got in first makes this match nothing.
      const claimed = await tx.salesOrder.updateMany({
        where: { id, status: so.status, ...(fullyRefunded ? {} : { claimedAt: null }) },
        data: { status: 'CANCELLED' },
      });
      if (!claimed.count) throw new BadRequestException('Order changed while being cancelled — reload and try again');
      // Looked at again now the order is ours: a refund may just have been raised.
      if ((await this.refundsByOrder([so], tx)).waiting.has(so.id)) throw new BadRequestException(refundWaiting);
      // Unpaid invoices are cancelled along with the order. Read again: a payment may have raised one just now.
      const current = await tx.invoice.findMany({ where: { salesOrderId: id, deletedAt: null, status: { not: 'CANCELLED' } } });
      for (const inv of current) {
        const cancelled = await tx.invoice.updateMany({
          // Refused if money arrived since the check above.
          where: { id: inv.id, ...(fullyRefunded ? {} : { paidAmount: { lte: 0 } }) },
          data: { status: 'CANCELLED' },
        });
        if (!cancelled.count) throw new BadRequestException('Order has paid invoices — refund the payments first');
        if (fullyRefunded) continue;
        await tx.productUnit.updateMany({
          // A unit a refund wrote off as damaged stays written off.
          where: { invoiceId: inv.id, status: { not: 'DAMAGED' } },
          data: { invoiceId: null, status: 'IN_STOCK', salesOrderId: null, warrantyStartDate: null, warrantyEndDate: null, performanceWarrantyEndDate: null },
        });
      }
      if (restoreStock) {
        const movements = await tx.stockMovement.findMany({ where: { refType: 'SalesOrder', refId: so.id } });
        // What a refund already took back is not out there to restore.
        const returned = await this.returnedPieces(tx, so.invoices.map((i) => i.id));
        for (const out of netStockOut(movements)) {
          const back = Math.min(out.quantity, returned.get(out.productId) ?? 0);
          returned.set(out.productId, (returned.get(out.productId) ?? 0) - back);
          if (out.quantity - back <= 0) continue;
          await this.stock.adjustStock(tx, {
            productId: out.productId,
            warehouseId: out.warehouseId,
            delta: out.quantity - back,
            type: 'IN',
            userId,
            reason: `Sales order ${so.number} cancelled — stock restored`,
            refType: 'SalesOrder',
            refId: so.id,
          });
        }
      }
      // Release any serial units assigned to this order but not yet invoiced —
      // again, not on a refunded order, where the refund already said where
      // each unit ended up.
      if (!fullyRefunded) {
        await tx.productUnit.updateMany({
          where: { salesOrderId: so.id, invoiceId: null, status: 'SOLD' },
          data: { status: 'IN_STOCK', salesOrderId: null },
        });
      }
    });
    await this.audit.log(userId, 'CANCEL', 'SalesOrder', id, { number: so.number, stockRestored: restoreStock, fullyRefunded });
    return this.findOne(id);
  }

  /**
   * What still points at a cancelled order, and would therefore lose its
   * reference if the row were really deleted.
   *
   * Cancelled invoices count. They carry a number issued out of the same
   * sequence as every live invoice, so the order behind them has to stay
   * reachable. Stock movements count for the same reason from the inventory
   * side: a confirmed order writes an OUT movement and cancelling writes the
   * matching IN, and those two rows reference the order by id. They are a loose
   * reference with no foreign key, so nothing but this count protects them.
   *
   * Every foreign key into SalesOrder is optional, which means the database
   * would answer a delete by quietly nulling those links rather than refusing —
   * so the check has to happen here, before the delete, not be left to the
   * schema.
   */
  private async orderUsage(id: string) {
    const [invoices, serviceJobs, installations, units, stockMovements] = await Promise.all([
      this.prisma.invoice.count({ where: { salesOrderId: id, deletedAt: null } }),
      this.prisma.serviceJob.count({ where: { salesOrderId: id } }),
      this.prisma.installation.count({ where: { salesOrderId: id } }),
      this.prisma.productUnit.count({ where: { salesOrderId: id } }),
      this.prisma.stockMovement.count({ where: { refType: 'SalesOrder', refId: id } }),
    ]);
    return { invoices, serviceJobs, installations, units, stockMovements };
  }

  /** Can this order be deleted outright? `remove()` re-checks server-side. */
  async usage(id: string): Promise<UsageReport> {
    const so = await this.prisma.salesOrder.findFirst({ where: { id }, select: { status: true } });
    if (!so) throw new NotFoundException('Sales order not found');
    const counts = await this.orderUsage(id);
    return {
      used: !isUnused(counts),
      usedBy: usedBy(counts),
      // A live order is deleted by cancelling it first: cancelling is what puts
      // the stock back and voids the invoices. Deleting straight from CONFIRMED
      // would drop the order while its goods stayed out of inventory.
      blockedReason: so.status === 'CANCELLED' ? undefined : 'NOT_CANCELLED',
      archivable: so.status === 'CANCELLED',
    };
  }

  /**
   * Delete a cancelled order: permanently when nothing came of it, archived when
   * it left invoices or stock movements behind. See `common/safe-delete.ts`.
   *
   * An order cancelled before it was ever confirmed is a typo — no invoice, no
   * movement, nothing referring to it — and purging it is what stops the list
   * filling with mistakes. One that was confirmed, invoiced and then cancelled
   * is history: it drops out of the list but the documents still resolve.
   */
  async remove(userId: string, id: string): Promise<SafeDeleteResult> {
    const so = await this.prisma.salesOrder.findFirst({ where: { id } });
    if (!so) throw new NotFoundException('Sales order not found');
    if (so.deletedAt) throw new BadRequestException('Order is already deleted');
    if (so.status !== 'CANCELLED')
      throw new BadRequestException('Only a cancelled order can be deleted — cancel it first');

    const counts = await this.orderUsage(id);
    if (!isUnused(counts)) {
      // Only the order leaves the list; what points at it is left as it is.
      await this.prisma.salesOrder.update({ where: { id }, data: { deletedAt: new Date() } });
      await this.audit.log(userId, 'ARCHIVE', 'SalesOrder', id, { number: so.number });
      return { success: true, mode: 'ARCHIVED', usedBy: usedBy(counts) };
    }

    // Items cascade with the order.
    await this.prisma.salesOrder.delete({ where: { id } });
    await this.audit.log(userId, 'PURGE', 'SalesOrder', id, { number: so.number });
    return { success: true, mode: 'PURGED', usedBy: {} };
  }

  /** Bring an archived order back into the active list. */
  async restore(userId: string, id: string) {
    const so = await this.prisma.salesOrder.findFirst({ where: { id } });
    if (!so) throw new NotFoundException('Sales order not found');
    if (!so.deletedAt) return { success: true, alreadyActive: true };
    await this.prisma.salesOrder.update({ where: { id }, data: { deletedAt: null } });
    await this.audit.log(userId, 'RESTORE', 'SalesOrder', id, { number: so.number });
    return { success: true, alreadyActive: false };
  }
}
