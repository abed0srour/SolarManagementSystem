import { runAsTenant } from '../common/tenant-context';
import { InvoicePdfService } from './invoice-pdf.service';

/** The name printed on customers' documents. */
const companyFor = (saved: unknown, accountName: string | null) => {
  const service = new InvoicePdfService(
    {
      setting: { findFirst: async () => (saved ? { value: saved } : null) },
      tenant: { findUnique: async () => (accountName ? { name: accountName } : null) },
    } as never,
    {} as never,
  );
  return runAsTenant('t1', () => (service as unknown as { company(): Promise<{ name: string; phone?: string }> }).company());
};

describe('company name on PDFs', () => {
  it('uses the saved company name', async () => {
    expect((await companyFor({ name: ' Sun Co ' }, 'Account')).name).toBe('Sun Co');
  });

  it('falls back to the store account name when the saved one is blank', async () => {
    expect(await companyFor({ name: '  ', phone: '03 000 000' }, 'Account')).toEqual({ name: 'Account', phone: '03 000 000' });
  });

  it('falls back to the store account name when no company details were saved', async () => {
    expect((await companyFor(null, 'Account')).name).toBe('Account');
  });

  it('prints no name rather than a made-up one', async () => {
    expect((await companyFor(null, null)).name).toBe('');
  });
});
