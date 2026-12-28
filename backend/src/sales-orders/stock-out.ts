export interface StockMove {
  productId: string;
  warehouseId: string;
  type: string;
  quantity: unknown;
}

/**
 * What an order actually has off the shelf, per product and warehouse, read
 * from its stock movements.
 *
 * Cancelling restores this rather than recomputing from the order lines:
 * orders confirmed while bundle quantities were not multiplied deducted less
 * than their lines say, and restoring by the lines would invent stock.
 */
export function netStockOut(moves: StockMove[]): { productId: string; warehouseId: string; quantity: number }[] {
  const net = new Map<string, { productId: string; warehouseId: string; quantity: number }>();
  for (const { productId, warehouseId, type, quantity } of moves) {
    const key = `${productId}|${warehouseId}`;
    const row = net.get(key) ?? { productId, warehouseId, quantity: 0 };
    const signed = type === 'OUT' ? Number(quantity) : -Number(quantity);
    row.quantity = Math.round((row.quantity + signed) * 1000) / 1000;
    net.set(key, row);
  }
  return [...net.values()].filter((r) => r.quantity > 0);
}
