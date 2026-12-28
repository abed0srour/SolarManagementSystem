import { assertCustomLines } from './custom-items';
import { calcOrderProfit } from '../common/order-profit';

const custom = { description: 'Roof bracket', costPrice: 4 };

describe('assertCustomLines', () => {
  it.each(['ADMIN', 'MANAGER'])('lets %s add a custom item', (role) => {
    expect(() => assertCustomLines([custom], role)).not.toThrow();
  });

  it.each(['STAFF', 'VIEWER'])('refuses a new custom item from %s', (role) => {
    expect(() => assertCustomLines([custom], role)).toThrow('Only an admin or manager');
  });

  it('lets staff keep a custom item already on the order', () => {
    expect(() => assertCustomLines([custom], 'STAFF', [{ ...custom, costPrice: '4.00' }])).not.toThrow();
  });

  it('refuses staff changing its cost', () => {
    expect(() => assertCustomLines([{ ...custom, costPrice: 1 }], 'STAFF', [custom])).toThrow('Only an admin or manager');
  });

  it('ignores catalogue lines and bundle headers', () => {
    expect(() => assertCustomLines([{ productId: 'p1' }, { isComposite: true }], 'STAFF')).not.toThrow();
  });

  it('needs a name, a cost and a name not used twice', () => {
    expect(() => assertCustomLines([{ description: '  ', costPrice: 1 }], 'ADMIN')).toThrow('needs a name');
    expect(() => assertCustomLines([{ description: 'x' }], 'ADMIN')).toThrow('cost price');
    expect(() => assertCustomLines([custom, { ...custom, description: 'roof bracket' }], 'ADMIN')).toThrow('twice');
  });
});

describe('profit on a custom item', () => {
  const line = { quantity: 2, lineTotal: 20, product: null };

  it('uses the cost typed on the line', () => {
    const p = calcOrderProfit({ items: [{ ...line, costPrice: 4 }] });
    expect(p).toMatchObject({ cost: 8, profit: 12, hasUnknownCost: false });
  });

  it('still flags a product-less line with no cost', () => {
    expect(calcOrderProfit({ items: [line] }).hasUnknownCost).toBe(true);
  });
});
