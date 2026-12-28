export interface SerialLine {
  productId: string;
  name: string;
  /** Serials the order needs for this product. */
  quantity: number;
  /** The order row that shows the picker. */
  rowId: string;
  inBundle: boolean;
}

const needsSerials = (i: any) =>
  Boolean(i.productId) &&
  !i.isComposite &&
  !i.product?.isService &&
  Boolean(i.product?.trackSerials) &&
  i.product?.requireSerialOnSale !== false;

/**
 * The serials an order needs, one entry per product — the same rule the server
 * applies. Bundle parts count their per-bundle quantity times the number of
 * bundles, and a product on several lines takes one combined list.
 *
 * Takes the order's top-level lines, each carrying its `subItems`.
 */
export function serialLines(items: any[]): SerialLine[] {
  const byProduct = new Map<string, SerialLine>();
  for (const row of items) {
    const parts: any[] = row.isComposite ? (row.subItems ?? []) : [row];
    for (const part of parts) {
      if (!needsSerials(part)) continue;
      const times = row.isComposite ? Number(row.quantity) : 1;
      const line = byProduct.get(part.productId) ?? {
        productId: part.productId,
        name: part.product?.name ?? part.description ?? '',
        quantity: 0,
        rowId: row.id,
        inBundle: Boolean(row.isComposite),
      };
      line.quantity = Math.round((line.quantity + Number(part.quantity) * times) * 1000) / 1000;
      byProduct.set(part.productId, line);
    }
  }
  return [...byProduct.values()];
}
