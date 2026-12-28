import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/**
 * Encryption for stored backups.
 *
 * In production the archives live in a public blob store, at a pathname built
 * from the tenant id, so the file itself has to be unreadable without the key.
 *
 * Layout: magic (6) | iv (12) | auth tag (16) | AES-256-GCM ciphertext.
 * The tenant id is authenticated along with the data, so one store's archive
 * cannot be opened as another's.
 */
const MAGIC = Buffer.from('SMSBK1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES + TAG_BYTES;

/** 32 bytes, base64. Null when unset; a wrong length is a mistake worth naming. */
export function parseBackupKey(raw: string | undefined): Buffer | null {
  if (!raw?.trim()) return null;
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must be 32 bytes, base64 encoded');
  return key;
}

export function isEncryptedBackup(body: Buffer): boolean {
  return body.length >= HEADER_BYTES && body.subarray(0, MAGIC.length).equals(MAGIC);
}

export function encryptBackup(body: Buffer, key: Buffer, tenantId: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(tenantId));
  const data = Buffer.concat([cipher.update(body), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), data]);
}

/** Archives written before encryption existed are returned as they are. */
export function decryptBackup(body: Buffer, key: Buffer | null, tenantId: string): Buffer {
  if (!isEncryptedBackup(body)) return body;
  if (!key) throw new Error('This backup is encrypted and BACKUP_ENCRYPTION_KEY is not set');
  const iv = body.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
  const tag = body.subarray(MAGIC.length + IV_BYTES, HEADER_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(tenantId));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body.subarray(HEADER_BYTES)), decipher.final()]);
  } catch {
    throw new Error('Cannot open this backup: wrong BACKUP_ENCRYPTION_KEY, or the file is damaged');
  }
}
