import { createHash } from 'crypto';

/** What another person changed means this order is not the one that was on screen. */
export const ORDER_CHANGED = 'This order was changed by someone else. Reload it.';

/**
 * A fingerprint of what an order says. Saving its lines replaces the rows, so
 * their ids stand for their contents.
 */
export const orderVersion = (order: {
  clientId: string;
  warehouseId: string;
  discountType?: string | null;
  discountValue: unknown;
  shippingFee: unknown;
  notes?: string | null;
  showSubItemsOnInvoice: boolean;
  isOpenInvoice: boolean;
  items: { id: string; subItems?: { id: string }[] }[];
}): string => {
  const lines = order.items.flatMap((i) => [i.id, ...(i.subItems ?? []).map((s) => s.id)]);
  const said = [
    order.clientId,
    order.warehouseId,
    order.discountType ?? null,
    Number(order.discountValue),
    Number(order.shippingFee),
    order.notes ?? null,
    order.showSubItemsOnInvoice,
    order.isOpenInvoice,
    [...new Set(lines)].sort(),
  ];
  return createHash('sha256').update(JSON.stringify(said)).digest('hex').slice(0, 32);
};
