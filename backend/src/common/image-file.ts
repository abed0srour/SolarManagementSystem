import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import type { StorageService } from './storage';

/** Under the 4.5 MB a request may be on Vercel, which nothing here can raise. */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

const KINDS = [
  { ext: '.jpg', mime: 'image/jpeg', is: (b: Buffer) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
  { ext: '.png', mime: 'image/png', is: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: '.webp', mime: 'image/webp', is: (b: Buffer) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
];

/**
 * What a file really is, read from its own first bytes. The name and type the
 * browser sends are the sender's word and are not used.
 */
export function imageKind(body: Buffer) {
  return KINDS.find((k) => k.is(body));
}

/** Stores an uploaded picture, named for what it really is. Anything else is refused. */
export async function storeImage(storage: StorageService, file?: Express.Multer.File) {
  if (!file) throw new BadRequestException('No file uploaded');
  const kind = imageKind(file.buffer);
  if (!kind) throw new BadRequestException('Only JPG, PNG or WEBP pictures can be uploaded');
  const filename = `${Date.now()}-${randomBytes(8).toString('hex')}${kind.ext}`;
  const stored = await storage.put(`uploads/${filename}`, file.buffer, kind.mime);
  return { filename, url: stored.url, mimeType: kind.mime };
}
