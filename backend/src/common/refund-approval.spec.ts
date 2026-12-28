import { RefundsController } from '../refunds/refunds.controller';
import { RefundsService } from '../refunds/refunds.service';

const staff = { id: 'u1', role: 'STAFF' } as any;
const manager = { id: 'u2', role: 'MANAGER' } as any;

describe('who can decide a refund', () => {
  const service = {
    approve: jest.fn(),
    reject: jest.fn(),
    remove: jest.fn(),
    restore: jest.fn(),
  };
  const controller = new RefundsController(service as any);

  it('refuses staff, and lets a manager through', () => {
    expect(() => controller.approve(staff, 'r1')).toThrow('admin or manager');
    expect(() => controller.reject(staff, 'r1', {})).toThrow('admin or manager');
    expect(() => controller.remove(staff, 'r1')).toThrow('admin or manager');
    expect(() => controller.restore(staff, 'r1')).toThrow('admin or manager');
    expect(service.approve).not.toHaveBeenCalled();
    controller.approve(manager, 'r1');
    expect(service.approve).toHaveBeenCalledWith('u2', 'r1');
  });
});

function refunds() {
  const order = { id: 'so1', status: 'CONFIRMED', warehouseId: 'w1', invoices: [{ id: 'i1' }] };
  const invoice = {
    id: 'i1',
    type: 'SALE',
    clientId: 'c1',
    items: [{ id: 'l1', productId: 'p1', quantity: 2, unitPrice: 100, parentItemId: null }],
  };
  const prisma = {
    salesOrder: { findUnique: async () => order },
    invoice: { findUnique: async () => invoice },
    returnItem: { aggregate: async () => ({ _sum: { quantity: null } }) },
    refund: { create: async ({ data }: any) => ({ id: 'r1', status: 'PENDING', ...data }) },
  };
  const svc = new RefundsService(
    prisma as any,
    { log: jest.fn() } as any,
    { next: async () => 'R-1' } as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const approve = jest.spyOn(svc, 'approve').mockResolvedValue({} as any);
  const complete = jest.spyOn(svc, 'complete').mockResolvedValue({ status: 'COMPLETED' } as any);
  const dto = (unitPrice: number) => ({ salesOrderId: 'so1', invoiceId: 'i1', items: [{ productId: 'p1', quantity: 1, unitPrice }] });
  return { svc, approve, complete, dto };
}

describe('refunding from an order', () => {
  it('leaves a staff refund waiting for approval', async () => {
    const { svc, approve, complete, dto } = refunds();
    await expect(svc.createFromOrder('u1', 'STAFF', dto(100))).resolves.toMatchObject({ status: 'PENDING' });
    expect(approve).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it('completes a manager refund at once', async () => {
    const { svc, approve, complete, dto } = refunds();
    await svc.createFromOrder('u2', 'MANAGER', dto(100));
    expect(approve).toHaveBeenCalled();
    expect(complete).toHaveBeenCalled();
  });

  it('refuses a price above the invoiced one', async () => {
    const { svc, dto } = refunds();
    await expect(svc.create('u2', dto(1000))).rejects.toThrow('exceeds the invoiced price (100)');
    await expect(svc.create('u2', dto(60))).resolves.toMatchObject({ totalAmount: 60 });
  });
});
