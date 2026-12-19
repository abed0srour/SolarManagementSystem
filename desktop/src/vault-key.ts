import { randomBytes } from 'crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';

/** The part of Electron's `safeStorage` we use. A fake stands in for it in tests. */
export interface Cipher {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(sealed: Buffer): string;
}

export type VaultKeyResult = { key: string; created: boolean; replacedUnreadable: boolean };

const FILE = 'vault.key';

/**
 * The per-device key the backend uses to seal offline sign-in data (DESKTOP_VAULT_KEY: 32 random bytes, base64).
 *
 * On disk it only exists wrapped by Electron `safeStorage` (Windows DPAPI: readable only by this Windows user
 * on this PC). If DPAPI is not available the app refuses to continue: it never writes the key in plain text.
 *
 * If the file can no longer be unwrapped (new Windows profile, restored backup), a fresh key replaces it and the
 * old file is kept aside. Anything sealed with the old key becomes unreadable, which the backend treats as a
 * revoked offline sign-in: the user signs in online once and it is set up again. Nothing is lost.
 *
 * The key is never logged. Callers must not log it either.
 */
export function loadOrCreateVaultKey(dir: string, cipher: Cipher): VaultKeyResult {
  if (!cipher.isEncryptionAvailable()) {
    throw new Error('Windows secure storage (DPAPI) is not available, so offline sign-in cannot be protected.');
  }
  const file = join(dir, FILE);
  let replacedUnreadable = false;
  if (existsSync(file)) {
    try {
      const key = cipher.decryptString(readFileSync(file));
      if (Buffer.from(key, 'base64').length === 32) return { key, created: false, replacedUnreadable: false };
    } catch {
      /* fall through: unreadable */
    }
    renameSync(file, `${file}.unreadable-${Date.now()}`);
    replacedUnreadable = true;
  }
  const key = randomBytes(32).toString('base64');
  writeFileSync(file, cipher.encryptString(key), { mode: 0o600 });
  return { key, created: true, replacedUnreadable };
}
