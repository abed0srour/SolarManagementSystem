import { validateHeaderValue } from 'http';
import { attachment } from './backup.controller';

describe('backup file name', () => {
  it('is a valid header for an Arabic store name', () => {
    const value = attachment('متجر', 'backup-2026-12-31.zip');
    expect(() => validateHeaderValue('Content-Disposition', value)).not.toThrow();
    expect(decodeURIComponent(value)).toContain('متجر-backup-2026-12-31.zip');
  });
});
