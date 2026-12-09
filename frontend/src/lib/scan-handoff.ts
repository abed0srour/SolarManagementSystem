/**
 * Handoff between the scan screen and the sales-order form.
 *
 * The scanned units travel through sessionStorage rather than the URL: a
 * pallet's worth of serials is far past what a query string should carry, and
 * the payload is single-use scratch that should not survive a tab closing.
 */

export const SCAN_HANDOFF_KEY = 'sms_scan_to_order';

export type ScannedUnit = {
  serialNumber: string;
  productId: string;
  sku: string;
  name: string;
  salePrice: number;
  costPrice: number;
  warehouseId: string | null;
  warehouseName: string | null;
};

/*
 * Serials scanned while building an order. The order is saved as a draft and
 * serials are only recorded when it is confirmed, so they wait here, keyed by
 * the new order's id, until the confirm dialog asks for them. This lives in
 * localStorage, i.e. on this browser only — confirm on the same machine.
 */
const PENDING_PREFIX = 'sms_order_serials:';

export function stashPendingSerials(orderId: string, units: ScannedUnit[]) {
  const byProduct: Record<string, string[]> = {};
  for (const u of units) (byProduct[u.productId] ??= []).push(u.serialNumber);
  try {
    localStorage.setItem(PENDING_PREFIX + orderId, JSON.stringify(byProduct));
  } catch {
    /* storage blocked: the operator just picks the serials at confirm */
  }
}

/**
 * Remembered serials for an order, trimmed to what it can still take: only
 * products actually on the order, never more than the ordered quantity.
 */
export function pendingSerialsFor(
  orderId: string,
  items: { productId?: string | null; quantity: any }[],
): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(PENDING_PREFIX + orderId);
    if (!raw) return {};
    const stored = JSON.parse(raw) as Record<string, string[]>;
    const out: Record<string, string[]> = {};
    for (const item of items) {
      const list = item.productId ? stored[item.productId] : undefined;
      if (item.productId && list?.length) out[item.productId] = list.slice(0, Number(item.quantity));
    }
    return out;
  } catch {
    return {};
  }
}

export function clearPendingSerials(orderId: string) {
  try {
    localStorage.removeItem(PENDING_PREFIX + orderId);
  } catch {
    /* nothing to clear */
  }
}

/**
 * Read the handoff and clear it in the same breath.
 *
 * Consuming it on read is deliberate: a reload of the order form should not
 * silently re-add lines the user has since deleted.
 */
export function takeScannedUnits(): ScannedUnit[] {
  try {
    const raw = sessionStorage.getItem(SCAN_HANDOFF_KEY);
    if (!raw) return [];
    sessionStorage.removeItem(SCAN_HANDOFF_KEY);
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ScannedUnit[]) : [];
  } catch {
    return [];
  }
}
