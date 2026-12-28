import { netStockOut } from './stock-out';

const move = (type: string, quantity: number, productId = 'panel') => ({ productId, warehouseId: 'main', type, quantity });

describe('netStockOut', () => {
  it('restores what was deducted, not what the order lines say', () => {
    expect(netStockOut([move('OUT', 2)])).toEqual([{ productId: 'panel', warehouseId: 'main', quantity: 2 }]);
  });

  it('adds up repeated deductions and keeps products apart', () => {
    expect(netStockOut([move('OUT', 2), move('OUT', 3), move('OUT', 1, 'inverter')])).toEqual([
      { productId: 'panel', warehouseId: 'main', quantity: 5 },
      { productId: 'inverter', warehouseId: 'main', quantity: 1 },
    ]);
  });

  it('restores nothing already put back', () => {
    expect(netStockOut([move('OUT', 4), move('IN', 4)])).toEqual([]);
  });
});
