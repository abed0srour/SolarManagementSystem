import { ValidationPipe } from '@nestjs/common';
import { RefundsController, RejectDto } from '../refunds/refunds.controller';
import { RefundsService } from '../refunds/refunds.service';
import { VALIDATION_OPTIONS } from './validation';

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
    total: 200,
    shippingFee: 0,
    items: [{ id: 'l1', productId: 'p1', quantity: 2, unitPrice: 100, lineTotal: 200, parentItemId: null }],
  };
  const prisma: any = {
    salesOrder: { findUnique: async () => order },
    invoice: { findUnique: async () => invoice, updateMany: async () => ({ count: 1 }) },
    returnItem: { aggregate: async () => ({ _sum: { quantity: null } }), findMany: async () => [] },
    refund: { create: async ({ data }: any) => ({ id: 'r1', status: 'PENDING', ...data }) },
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  const svc = new RefundsService(
    prisma as any,
    { log: jest.fn() } as any,
    { next: async () => 'R-1' } as any,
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

describe('rejecting a refund', () => {
  const pipe = new ValidationPipe(VALIDATION_OPTIONS);
  const send = (reason: string) => pipe.transform({ reason }, { type: 'body', metatype: RejectDto });

  it('trims the reason and limits its length', async () => {
    await expect(send('  Wrong item  ')).resolves.toMatchObject({ reason: 'Wrong item' });
    await expect(send('x'.repeat(501))).rejects.toThrow();
  });

  it('keeps the reason after the notes', async () => {
    const updateMany = jest.fn(async (_args: any) => ({ count: 1 }));
    const prisma = {
      refund: { findUnique: async () => ({ id: 'r1', number: 'R-1', status: 'PENDING', notes: 'Box opened' }), updateMany },
    };
    const svc = new RefundsService(prisma as any, { log: jest.fn() } as any, {} as any, {} as any, {} as any);
    await svc.reject('u2', 'r1', 'Wrong item');
    expect(updateMany.mock.calls[0][0].data).toMatchObject({ status: 'REJECTED', notes: 'Box opened\nRejected: Wrong item' });
  });
});

describe('what a refund may return', () => {
  const sale = () => {
    const units = [{ serialNumber: 'A', invoiceId: 'i1' }, { serialNumber: 'B', invoiceId: 'other' }];
    const count = async ({ where }: any) =>
      units.filter((u) => where.serialNumber.in.includes(u.serialNumber) && u.invoiceId === where.OR[0].invoiceId).length;
    const { svc } = refunds();
    Object.assign((svc as any).prisma, { productUnit: { count } });
    return (...items: any[]) => svc.create('u2', { invoiceId: 'i1', items });
  };
  const line = (quantity: number, serialNumbers?: string[]) => ({ productId: 'p1', quantity, unitPrice: 100, serialNumbers });

  it('counts an item listed on two lines together', async () => {
    await expect(sale()(line(2), line(1))).rejects.toThrow('exceeds invoiced quantity');
    await expect(sale()(line(1), line(1))).resolves.toMatchObject({ totalAmount: 200 });
  });

  it('refuses a serial number from another sale', async () => {
    await expect(sale()(line(1, ['B']))).rejects.toThrow('not sold on this sale');
    await expect(sale()(line(1, ['A']))).resolves.toMatchObject({ totalAmount: 100 });
  });

  it('refuses a serial number listed twice, or more serials than items', async () => {
    await expect(sale()(line(1, ['A']), line(1, ['A']))).rejects.toThrow('listed twice');
    await expect(sale()(line(1, ['A', 'C']))).rejects.toThrow('More serial numbers');
  });

  it('checks the serials again when the refund is completed', async () => {
    const refund = {
      id: 'r1',
      status: 'APPROVED',
      invoiceId: 'i1',
      invoice: { salesOrderId: null },
      items: [{ productId: 'p1', quantity: 1, condition: 'DAMAGED', serialNumbers: ['A'] }],
    };
    const tx = {
      refund: { updateMany: async () => ({ count: 1 }) },
      productUnit: { updateMany: jest.fn(async () => ({ count: 0 })) },
    };
    const prisma = { refund: { findUnique: async () => refund }, $transaction: async (fn: any) => fn(tx) };
    const svc = new RefundsService(prisma as any, {} as any, {} as any, {} as any, {} as any);
    await expect(svc.complete('u2', 'r1', 'w1')).rejects.toThrow('not sold on this sale');
  });
});
