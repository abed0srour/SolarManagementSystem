import { straySerials } from './serial-requirements';

const items = [
  { id: 'bundle', productId: null, isComposite: true, quantity: 2 },
  { id: 'part', parentItemId: 'bundle', productId: 'panel', quantity: 3 },
  { id: 'line', productId: 'cable', quantity: 1 },
];
const give = (productId: string, n: number) => [{ productId, serialNumbers: Array.from({ length: n }, (_, i) => `${productId}-${i}`) }];

describe('serial numbers against the order', () => {
  it('allows up to the pieces sold, bundles included', () => {
    expect(straySerials(items, give('panel', 6))).toBeNull();
    expect(straySerials(items, give('cable', 1))).toBeNull();
    expect(straySerials(items, [])).toBeNull();
  });

  it('refuses a product that is not on the order, or too many', () => {
    expect(straySerials(items, give('inverter', 1))).toMatch('not on this order');
    expect(straySerials(items, give('panel', 7))).toMatch('More serial numbers');
  });
});
