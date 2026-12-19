import { isFullyReceived, receiptDiscrepancies } from './receiving';

const items = [{ productId: 'p1', quantity: 1000, receivedQty: 0 }];

describe('receiptDiscrepancies (bulk receiving)', () => {
  it('accepts a large quantity in one action with no discrepancy', () => {
    expect(receiptDiscrepancies(items, [{ productId: 'p1', quantity: 1000 }])).toEqual([]);
  });

  it('accepts exactly the remaining quantity after a partial receipt', () => {
    const partial = [{ productId: 'p1', quantity: 1000, receivedQty: 400 }];
    expect(receiptDiscrepancies(partial, [{ productId: 'p1', quantity: 600 }])).toEqual([]);
  });

  it('flags one unit over (allowed, not blocked)', () => {
    const out = receiptDiscrepancies(items, [{ productId: 'p1', quantity: 1001 }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('received 1001 exceeds ordered 1000');
  });

  it('counts what an earlier receipt already took', () => {
    const partial = [{ productId: 'p1', quantity: 1000, receivedQty: 400 }];
    expect(receiptDiscrepancies(partial, [{ productId: 'p1', quantity: 601 }])).toHaveLength(1);
  });

  it('accumulates two lines for the same product in one request', () => {
    const out = receiptDiscrepancies(items, [
      { productId: 'p1', quantity: 600 },
      { productId: 'p1', quantity: 600 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('received 1200');
  });

  it('flags a product that is not on the PO', () => {
    expect(receiptDiscrepancies(items, [{ productId: 'zz', quantity: 1 }])[0]).toContain('was not on the PO');
  });
});

describe('isFullyReceived', () => {
  it('is true only when every item is complete', () => {
    expect(isFullyReceived([{ quantity: 5, receivedQty: 5 }, { quantity: 2, receivedQty: 3 }])).toBe(true);
    expect(isFullyReceived([{ quantity: 5, receivedQty: 4 }])).toBe(false);
  });
});
