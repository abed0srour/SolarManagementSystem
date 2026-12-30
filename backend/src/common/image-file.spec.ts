import { imageKind, storeImage } from './image-file';
import type { StorageService } from './storage';

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const WEBP = Buffer.from('RIFF1234WEBPVP8 ', 'latin1');

const file = (buffer: Buffer, originalname: string, mimetype: string) => ({ buffer, originalname, mimetype }) as Express.Multer.File;

describe('uploaded pictures', () => {
  const kept: { key: string; type?: string }[] = [];
  const storage = {
    put: async (key: string, _body: Buffer, type?: string) => {
      kept.push({ key, type });
      return { url: `/api/${key}`, size: 1, uploadedAt: new Date() };
    },
  } as unknown as StorageService;

  it('knows a picture by its bytes', () => {
    expect([JPG, PNG, WEBP].map((b) => imageKind(b)?.ext)).toEqual(['.jpg', '.png', '.webp']);
    expect(imageKind(Buffer.from('<script>alert(1)</script>'))).toBeUndefined();
    expect(imageKind(Buffer.alloc(0))).toBeUndefined();
  });

  it('refuses a page that claims to be a picture, and stores nothing', async () => {
    await expect(storeImage(storage, file(Buffer.from('<html></html>'), 'a.png', 'image/png'))).rejects.toThrow('Only JPG, PNG or WEBP');
    await expect(storeImage(storage)).rejects.toThrow('No file uploaded');
    expect(kept).toHaveLength(0);
  });

  it('names a picture for what it is, not for what it was called', async () => {
    const stored = await storeImage(storage, file(PNG, 'evil.html', 'text/html'));
    expect(stored.filename).toMatch(/\.png$/);
    expect(stored.mimeType).toBe('image/png');
    expect(kept).toEqual([{ key: `uploads/${stored.filename}`, type: 'image/png' }]);
  });
});
