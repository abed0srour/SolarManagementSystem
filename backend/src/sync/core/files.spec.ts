import type { StorageService } from '../../common/storage';
import { receiveFile } from './files';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

describe('a picture arriving from a desktop', () => {
  const store = () => {
    const files = new Map<string, Buffer>();
    const storage = {
      get: async (k: string) => files.get(k) ?? null,
      put: async (k: string, b: Buffer) => (files.set(k, b), { url: `https://files/${k}` }),
      stat: async (k: string) => ({ url: `https://files/${k}` }),
    } as unknown as StorageService;
    return { files, storage };
  };

  it('is kept under its own name, and sending it twice gives the same address', async () => {
    const { storage } = store();
    const first = await receiveFile(storage, '17-ab.png', PNG);
    expect(first).toEqual({ url: 'https://files/uploads/17-ab.png' });
    await expect(receiveFile(storage, '17-ab.png', PNG)).resolves.toEqual(first);
  });

  it('never writes over another picture', async () => {
    const { storage, files } = store();
    await receiveFile(storage, '17-ab.png', PNG);
    await expect(receiveFile(storage, '17-ab.png', Buffer.concat([PNG, PNG]))).rejects.toThrow('already has that name');
    expect(files.get('uploads/17-ab.png')).toEqual(PNG);
  });

  it.each([['../17-ab.png', PNG], ['17-ab.jpg', PNG], ['17-ab.png', Buffer.from('text')], ['backup.json.gz', PNG]])(
    'refuses %s',
    async (name, body) => {
      await expect(receiveFile(store().storage, name, body)).rejects.toThrow('can be uploaded');
    },
  );
});
