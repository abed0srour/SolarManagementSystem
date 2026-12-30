import 'reflect-metadata';
import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import { ValidationPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { getMetadataStorage } from 'class-validator';
import { VALIDATION_OPTIONS } from './validation';
import { CategoriesController } from '../categories/categories.controller';
import { ClientsController } from '../clients/clients.controller';
import { InventoryController } from '../inventory/inventory.controller';
import { SuppliersController } from '../suppliers/suppliers.controller';

/** Bodies with no fixed set of fields. Each one is checked by hand where it is used. */
const UNCHECKED = new Set([
  'InvoicesController.previewSample', // a theme being tried out; only drawn, never saved
  'SettingsController.set', // a setting's value can be any JSON
  'SyncController.applied',
  'SyncController.push',
  'SyncController.feed',
  'SyncController.rows',
  'SyncController.lease',
]);

const SRC = join(__dirname, '..');

function filesEnding(suffix: string, dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesEnding(suffix, join(dir, e.name)) : e.name.endsWith(suffix) ? [join(dir, e.name)] : [],
  );
}

/** Every handler that takes a whole request body, and the type it declares. */
function bodies() {
  return filesEnding('.controller.ts').flatMap((file) =>
    Object.values<any>(require(file))
      .filter((c) => typeof c === 'function' && Reflect.hasMetadata('path', c))
      .flatMap((controller) =>
        Object.getOwnPropertyNames(controller.prototype).flatMap((method) => {
          const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, method) ?? {};
          return Object.entries<any>(args)
            .filter(([key, arg]) => Number(key.split(':')[0]) === RouteParamtypes.BODY && !arg.data)
            .map(([, arg]) => ({
              name: `${controller.name}.${method}`,
              file: relative(SRC, file),
              type: Reflect.getMetadata('design:paramtypes', controller.prototype, method)[arg.index],
            }));
        }),
      ),
  );
}

const hasRules = (type: unknown) =>
  typeof type === 'function' &&
  getMetadataStorage().getTargetValidationMetadatas(type, '', false, false).length > 0;

describe('request bodies are checked', () => {
  it('every body has a class with rules, apart from the listed ones', () => {
    const all = bodies();
    expect(all.length).toBeGreaterThan(40);
    expect(all.filter((b) => !hasRules(b.type) && !UNCHECKED.has(b.name)).map((b) => `${b.name} (${b.file})`)).toEqual([]);
  });

  // A service that accepts `any` lets a misspelt or wrongly typed field reach the database unnoticed.
  it('no service takes a request as `any`', () => {
    const loose = filesEnding('.service.ts').flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => /\b(dto|data|body|input|payload)\??: *(Partial<)?any\b/.test(line))
        .map((line) => `${relative(SRC, file)}: ${line.trim()}`),
    );
    expect(loose).toEqual([]);
  });

  const pipe = new ValidationPipe(VALIDATION_OPTIONS);
  const send = (controller: any, method: string, body: object) => {
    const types = Reflect.getMetadata('design:paramtypes', controller.prototype, method);
    return pipe.transform(body, { type: 'body', metatype: types[types.length - 1] });
  };
  /** What reaches Prisma: a field left undefined is not written. */
  const written = async (result: Promise<unknown>) => JSON.parse(JSON.stringify(await result));

  const edits: [any, string][] = [
    [ClientsController, 'update'],
    [SuppliersController, 'update'],
    [CategoriesController, 'update'],
    [CategoriesController, 'updateSub'],
    [CategoriesController, 'updateAttr'],
    [InventoryController, 'updateWarehouse'],
  ];

  it.each(edits)('$name.%s keeps only the fields it declares', async (controller, method) => {
    const sent = { name: 'New name', storeCredit: 5000, tenantId: 'another-store', deletedAt: null, id: 'x' };
    expect(await written(send(controller, method, sent))).toEqual({ name: 'New name' });
  });

  it.each(edits)('$name.%s refuses a blank name', async (controller, method) => {
    await expect(send(controller, method, { name: null })).rejects.toThrow();
  });

  it('does not let an edit set store credit or break a number', async () => {
    expect(await written(send(ClientsController, 'update', { storeCredit: 5000 }))).toEqual({});
    await expect(send(ClientsController, 'update', { creditLimit: 'abc' })).rejects.toThrow();
  });

  it('still saves what the client screen sends, including emptied fields', async () => {
    const sent = {
      name: 'Rami', type: 'BUSINESS', tier: 'WHOLESALE', creditLimit: 250, email: null, phone: null, notes: null,
      addresses: [{ label: 'Main', line1: 'Beirut', isBilling: true, isInstallation: true }],
    };
    expect(await written(send(ClientsController, 'update', sent))).toEqual(sent);
  });

  it('checks an address sent with an edit', async () => {
    await expect(send(ClientsController, 'update', { addresses: [{ line1: '' }] })).rejects.toThrow();
  });

  it('still archives and restores through an edit', async () => {
    expect(await written(send(SuppliersController, 'update', { isActive: false }))).toEqual({ isActive: false });
    expect(await written(send(InventoryController, 'updateWarehouse', { isActive: true }))).toEqual({ isActive: true });
  });
});
