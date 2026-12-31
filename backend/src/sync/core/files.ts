import { BadRequestException, ConflictException } from '@nestjs/common';
import { extname } from 'path';
import type { Pool } from 'pg';
import { imageKind } from '../../common/image-file';
import type { StorageService } from '../../common/storage';

/**
 * A picture added on the desktop is a file on that PC, and its records hold a
 * local address for it. Before those records go up, the file goes up and every
 * local copy of the address is changed to the website's.
 */
export interface FileTransport {
  sendFile(name: string, body: Buffer): Promise<{ url: string }>;
}
export type ReadFile = (name: string) => Promise<Buffer | null>;

/** The names `storeImage` gives, and nothing else: no paths, no other kinds of file. */
const NAME = '[0-9]+-[0-9a-f]+\\.(?:jpg|png|webp)';
const LOCAL_ADDRESS = new RegExp(`/api/uploads/(${NAME})`, 'g');

export async function sendFiles(local: Pool, transport: FileTransport, read: ReadFile): Promise<void> {
  const rows = await local.query(
    `SELECT "newRow"::text AS row FROM "SyncChange" WHERE "status" = 'PENDING' AND "newRow"::text LIKE '%/api/uploads/%'`,
  );
  const names = new Set(rows.rows.flatMap((r) => [...(r.row as string).matchAll(LOCAL_ADDRESS)].map((m) => m[1])));
  for (const name of names) {
    const body = await read(name);
    if (!body) continue; // the file is gone from this PC: the record still has to be sent
    const { url } = await transport.sendFile(name, body);
    await readdress(local, `/api/uploads/${name}`, url);
  }
}

async function readdress(local: Pool, from: string, to: string) {
  if (from === to) return;
  const c = await local.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('sync.applying', 'on', true)`); // not a change of its own to send
    await c.query(`UPDATE "Attachment" SET "path" = $2 WHERE "path" = $1`, [from, to]);
    await c.query(`UPDATE "Product" SET "imageUrl" = $2 WHERE "imageUrl" = $1`, [from, to]);
    await c.query(`UPDATE "Setting" SET "value" = replace("value"::text, $1, $2)::jsonb WHERE strpos("value"::text, $1) > 0`, [from, to]);
    await c.query(
      `UPDATE "SyncChange" SET "oldRow" = replace("oldRow"::text, $1, $2)::jsonb, "newRow" = replace("newRow"::text, $1, $2)::jsonb
        WHERE "status" <> 'SENT' AND (strpos("oldRow"::text, $1) > 0 OR strpos("newRow"::text, $1) > 0)`,
      [from, to],
    );
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** The website's side. A name already taken by other bytes is never written over. */
export async function receiveFile(storage: StorageService, name: string, body?: Buffer) {
  const kind = body && imageKind(body);
  if (!body || !kind || !new RegExp(`^${NAME}$`).test(name) || extname(name) !== kind.ext) {
    throw new BadRequestException('Only JPG, PNG or WEBP pictures can be uploaded');
  }
  const key = `uploads/${name}`;
  const there = await storage.get(key);
  if (!there) return { url: (await storage.put(key, body, kind.mime)).url };
  if (!there.equals(body)) throw new ConflictException('A different picture already has that name');
  return { url: (await storage.stat(key))!.url };
}
