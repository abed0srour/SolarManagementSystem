import { StockService } from './stock.service';

/**
 * Two sales can both look at the shelf before either takes from it. The stub
 * answers that first look with the old count, while `updateMany` tests its
 * condition against the current one, as the database does.
 */
function stubTx(onShelf: number) {
  let quantity = onShelf;
  const tx = {
    stockLevel: {
      upsert: async () => ({ id: 'sl1', quantity: onShelf }),
      findUnique: async () => ({ id: 'sl1', quantity }),
      updateMany: async ({ where, data }: any) => {
        if (where.quantity && quantity < where.quantity.gte) return { count: 0 };
        quantity += data.quantity.increment;
        return { count: 1 };
      },
    },
    stockMovement: { create: jest.fn() },
    product: { findUnique: async () => ({ name: 'Panel' }) },
    warehouse: { findUnique: async () => ({ name: 'Main' }) },
  };
  return { tx: tx as any, left: () => quantity };
}

const svc = new StockService({} as any, {} as any, {} as any);
const move = (tx: any, delta: number) =>
  svc.adjustStock(tx, { productId: 'p1', warehouseId: 'w1', delta, type: 'OUT', userId: 'u1' });

describe('stock never goes below zero', () => {
  it('refuses the second of two sales that together exceed the shelf', async () => {
    const { tx, left } = stubTx(5);

    const results = await Promise.allSettled([move(tx, -4), move(tx, -4)]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as PromiseRejectedResult).reason.message).toContain('available 1, required 4');
    expect(left()).toBe(1);
    expect(tx.stockMovement.create).toHaveBeenCalledTimes(1);
  });

  it('allows taking exactly what is left, and adding stock', async () => {
    const { tx, left } = stubTx(5);

    await move(tx, -5);
    await move(tx, 3);

    expect(left()).toBe(3);
  });
});
