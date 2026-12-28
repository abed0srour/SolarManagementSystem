import { InvoicesService } from '../invoices/invoices.service';

/** Units and one invoice; `updateMany` and `findMany` apply the parts of `where` used here. */
function stub(units: any[]) {
  const invoice: any = { id: 'i1', number: 'INV-1', status: 'UNPAID', paidAmount: 0, issueDate: new Date('2026-01-10'), salesOrderId: null, deletedAt: null };
  const audits: any[] = [];
  const fits = (row: any, where: any) =>
    Object.entries(where).every(([key, want]: [string, any]) => {
      if (want?.in) return want.in.includes(row[key]);
      if (want?.lte !== undefined) return row[key] <= want.lte;
      if (want && typeof want === 'object' && 'not' in want) return row[key] !== want.not;
      return row[key] === want;
    });
  const update = (rows: any[]) => async ({ where, data }: any) => {
    const found = rows.filter((r) => fits(r, where));
    found.forEach((r) => Object.assign(r, data));
    return { count: found.length };
  };
  const prisma: any = {
    invoice: { findUnique: async () => ({ ...invoice }), findFirst: async () => null, updateMany: update([invoice]) },
    payment: { count: async () => 0 },
    refund: { count: async () => 0 },
    productUnit: {
      findMany: async ({ where }: any) =>
        units.filter((u) => fits(u, where)).map((u) => ({ ...u, product: { warrantyMonths: 12, performanceWarrantyMonths: null } })),
      updateMany: update(units),
      update: async ({ where, data }: any) => Object.assign(units.find((u) => u.id === where.id), data),
    },
    auditLog: {
      create: async ({ data }: any) => audits.push(data),
      findFirst: async () => audits[audits.length - 1] ?? null,
    },
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  return { service: new InvoicesService(prisma, { log: jest.fn() } as any, {} as any), invoice };
}

const unit = (id: string, salesOrderId: string | null) => ({ id, salesOrderId, status: 'SOLD', invoiceId: 'i1' as string | null, warrantyEndDate: new Date() as Date | null });

describe('serial numbers on a deleted or cancelled invoice', () => {
  it('returns its own units to stock and keeps order units sold', async () => {
    const units = [unit('direct', null), unit('ordered', 'so1')];
    const { service } = stub(units);

    await service.remove('u1', 'i1');

    expect(units.map((u) => [u.status, u.invoiceId, u.warrantyEndDate])).toEqual([
      ['IN_STOCK', null, null],
      ['SOLD', null, null],
    ]);
  });

  it('does the same when the invoice is cancelled', async () => {
    const units = [unit('ordered', 'so1')];
    const { service } = stub(units);

    await service.cancel('u1', 'i1');

    expect(units[0]).toMatchObject({ status: 'SOLD', invoiceId: null });
  });

  it('takes its units out again when restored', async () => {
    const units = [unit('direct', null)];
    const { service, invoice } = stub(units);
    await service.remove('u1', 'i1');

    await service.restore('u1', 'i1');

    expect(units[0]).toMatchObject({ status: 'SOLD', invoiceId: 'i1', warrantyEndDate: new Date('2027-01-10') });
    expect(invoice.deletedAt).toBeNull();
  });

  it('refuses to restore once a unit has been sold again', async () => {
    const units = [unit('direct', null)];
    const { service } = stub(units);
    await service.remove('u1', 'i1');
    Object.assign(units[0], { status: 'SOLD', invoiceId: 'i2' });

    await expect(service.restore('u1', 'i1')).rejects.toThrow('sold or moved');
  });
});
