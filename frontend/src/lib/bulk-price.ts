import { splitLine } from './csv';

export type BulkRow = { sku: string; costPrice?: number; salePrice?: number; bad: boolean };

/** 1200, 1,200 or 12.50. Not a negative, and not a comma used as the decimal point. */
const PRICE = /^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/;

/** Lines of `sku, cost, sale` separated by commas, semicolons or tabs; an empty price is left as it is. */
export function parseBulkPrices(text: string): BulkRow[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^sku[,;\t]/i.test(line))
    .map((line) => {
      const delimiter = line.includes('\t') ? '\t' : line.includes(';') ? ';' : ',';
      const [sku, cost = '', sale = '', ...extra] = splitLine(line, delimiter);
      const price = (v: string) => (PRICE.test(v) ? Number(v.replace(/,/g, '')) : undefined);
      const wrong = (v: string) => v !== '' && !PRICE.test(v);
      return { sku, costPrice: price(cost), salePrice: price(sale), bad: !sku || wrong(cost) || wrong(sale) || extra.some(Boolean) };
    });
}
