export type ReceiptLine = { productId: string; quantity: number };
export type ReceiptItem = { productId: string; quantity: number; receivedQty: number };

/**
 * Over-receipt is allowed but flagged (it is never a hard block). Pure so the
 * boundaries can be tested without a database. `items` must be the rows as
 * read inside the receiving transaction, after the PO row is locked.
 */
export function receiptDiscrepancies(items: ReceiptItem[], lines: ReceiptLine[]): string[] {
  const out: string[] = [];
  // Lines for the same product in one request accumulate against the same item.
  const pending = new Map<string, number>();
  for (const line of lines) {
    const item = items.find((i) => i.productId === line.productId);
    if (!item) {
      out.push(`Product #${line.productId} was not on the PO`);
      continue;
    }
    const total = item.receivedQty + (pending.get(line.productId) ?? 0) + line.quantity;
    pending.set(line.productId, (pending.get(line.productId) ?? 0) + line.quantity);
    if (total > item.quantity) {
      out.push(`Product #${line.productId}: received ${total} exceeds ordered ${item.quantity}`);
    }
  }
  return out;
}

/** True once every item has been received in full. */
export const isFullyReceived = (items: { quantity: number; receivedQty: number }[]) =>
  items.every((i) => i.receivedQty >= i.quantity);
