import { writeSubItems } from './composite-items';

it('gives each of two bundles with one name its own parts', async () => {
  const written: any[] = [];
  const table = {
    findMany: async () => [
      { id: 'small', description: 'Kit', quantity: 1, unitPrice: 100, lineTotal: 100 },
      { id: 'big', description: 'Kit', quantity: 1, unitPrice: 900, lineTotal: 900 },
    ],
    createMany: async ({ data }: any) => void written.push(...data),
  };
  const line = (unitPrice: number, productId: string) => ({
    isComposite: true, description: 'Kit', quantity: 1, unitPrice, lineTotal: unitPrice, _subItems: [{ productId }],
  });
  await writeSubItems(table, 'salesOrderId', 'so', [line(900, 'inverter'), line(100, 'cable')] as never);
  expect(written.map((w) => [w.productId, w.parentItemId])).toEqual([['inverter', 'big'], ['cable', 'small']]);
});
