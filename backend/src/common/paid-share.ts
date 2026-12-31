/**
 * The part of each line's price that was really paid: an order discount comes off,
 * shipping does not count, and a deposit invoiced earlier is still money paid.
 */
export const paidShare = (invoice: {
  total: unknown;
  shippingFee: unknown;
  items: { lineTotal: unknown; parentItemId?: string | null }[];
}) => {
  let lines = 0;
  let deposits = 0;
  for (const i of invoice.items.filter((x) => !x.parentItemId)) {
    const value = Number(i.lineTotal);
    if (value > 0) lines += value;
    else deposits -= value;
  }
  return lines ? Math.max(0, Number(invoice.total) - Number(invoice.shippingFee) + deposits) / lines : 1;
};

