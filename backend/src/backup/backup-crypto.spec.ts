import { randomBytes } from 'crypto';
import { decryptBackup, encryptBackup, isEncryptedBackup, parseBackupKey } from './backup-crypto';

const key = randomBytes(32);
const plain = Buffer.from('customer data');

describe('backup encryption', () => {
  it('round-trips, without leaving the content readable', () => {
    const sealed = encryptBackup(plain, key, 'tenant-a');

    expect(isEncryptedBackup(sealed)).toBe(true);
    expect(sealed.includes(plain)).toBe(false);
    expect(decryptBackup(sealed, key, 'tenant-a').equals(plain)).toBe(true);
  });

  it('refuses a wrong key, another tenant, or an altered file', () => {
    const sealed = encryptBackup(plain, key, 'tenant-a');
    const altered = Buffer.from(sealed);
    altered[altered.length - 1] ^= 1;

    expect(() => decryptBackup(sealed, randomBytes(32), 'tenant-a')).toThrow('Cannot open');
    expect(() => decryptBackup(sealed, key, 'tenant-b')).toThrow('Cannot open');
    expect(() => decryptBackup(altered, key, 'tenant-a')).toThrow('Cannot open');
    expect(() => decryptBackup(sealed, null, 'tenant-a')).toThrow('not set');
  });

  it('passes through archives written before encryption', () => {
    expect(decryptBackup(plain, null, 'tenant-a')).toBe(plain);
  });

  it('accepts only a 32 byte key', () => {
    expect(parseBackupKey(undefined)).toBeNull();
    expect(parseBackupKey(key.toString('base64'))?.equals(key)).toBe(true);
    expect(() => parseBackupKey('too-short')).toThrow('32 bytes');
  });
});
