import { writeFileSync } from 'fs';
import { PDFDocument } from 'pdf-lib';
import { InvoicePdfService } from './invoice-pdf.service';

/** No database: the service only reads the order and two settings. */
const serviceFor = (po: unknown) =>
  new InvoicePdfService(
    {
      purchaseOrder: { findUnique: async () => po },
      setting: { findFirst: async ({ where }: { where: { key: string } }) => (where.key === 'company' ? { value: { name: 'Test Solar', phone: '03 000 000' } } : null) },
    } as never,
    { get: async () => null } as never,
  );

const order = (lines: number, deliveryCost = 0) => ({
  number: 'PO-00042',
  createdAt: new Date('2026-12-01T10:00:00Z'),
  expectedDelivery: new Date('2026-12-10T00:00:00Z'),
  currency: 'USD',
  supplier: { name: 'Sun Supplier', phone: '01 111 111' },
  items: Array.from({ length: lines }, (_, i) => ({ product: { name: `Panel model ${i + 1}` }, quantity: 4, unitCost: '125.50', lineTotal: '502.00' })),
  subtotal: String(502 * lines),
  deliveryCost: String(deliveryCost),
  total: String(502 * lines + deliveryCost),
});

describe('purchase order PDF', () => {
  it('fits a short order with delivery cost on one page', async () => {
    const bytes = await serviceFor(order(3, 75)).purchaseOrder('po1');
    if (process.env.PO_PDF_OUT) writeFileSync(process.env.PO_PDF_OUT, bytes);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });

  it('continues a long order on further pages', async () => {
    const bytes = await serviceFor(order(60)).purchaseOrder('po1');
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(1);
  });

  it('says so when the order does not exist', async () => {
    await expect(serviceFor(null).purchaseOrder('missing')).rejects.toThrow('Purchase order not found');
  });
});
