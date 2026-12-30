/** The photo route over real HTTP: who may use it, and what it takes. */
import 'reflect-metadata';
import { INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { requiredPermission } from '../auth/permissions';
import { StorageService } from '../common/storage';
import { MAX_UPLOAD_BYTES } from '../common/image-file';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';

@Module({
  controllers: [ProductsController],
  providers: [
    { provide: ProductsService, useValue: {} },
    { provide: StorageService, useValue: { put: async (key: string) => ({ url: `/api/${key}`, size: 1, uploadedAt: new Date() }) } },
  ],
})
class PhotoOnly {}

describe('product photo upload', () => {
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    app = await NestFactory.create(PhotoOnly, { logger: false });
    await app.listen(0);
    url = `${await app.getUrl()}/products/photo`.replace('[::1]', 'localhost');
  });
  afterAll(() => app.close());

  const send = async (bytes: Buffer) => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), 'p.png');
    const res = await fetch(url, { method: 'POST', body: form });
    return { status: res.status, body: (await res.json()) as { url?: string } };
  };
  const png = (size: number) =>
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size)]);

  it('returns the address of a picture, including one far over the old 100 KB', async () => {
    const res = await send(png(2 * 1024 * 1024));
    expect(res.status).toBe(201);
    expect(res.body.url).toMatch(/^\/api\/uploads\/.+\.png$/);
  });

  it('refuses a fake picture and an oversized one', async () => {
    expect((await send(Buffer.from('<script></script>'))).status).toBe(400);
    expect((await send(png(MAX_UPLOAD_BYTES))).status).toBe(413);
  });

  it('is open to whoever may edit products', () => {
    expect(requiredPermission('POST', '/api/products/photo')?.permission).toBe('catalog.write');
  });
});
