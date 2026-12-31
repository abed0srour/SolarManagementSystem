import type { INestApplication } from '@nestjs/common';
import { json, NextFunction, Request, Response } from 'express';

/**
 * One batch is one desktop transaction and cannot be split, so a large receiving
 * must fit in a single request. The default of 100 KB refused it on every retry.
 * This limit counts the bytes after decompressing: the desktop compresses large
 * batches, which keeps them under Vercel's 4.5 MB request limit on the wire.
 */
export const SYNC_BODY_LIMIT = '20mb';

/** Raises the JSON body limit for /api/sync only. Call before the app initialises. */
export function useSyncBodyLimit(app: INestApplication) {
  const parse = json({ limit: SYNC_BODY_LIMIT });
  // Wrapped on purpose: Nest skips its own JSON parser for EVERY route if it
  // finds a middleware already registered under the name `jsonParser`.
  app.use('/api/sync', function syncJsonParser(req: Request, res: Response, next: NextFunction) {
    parse(req, res, next);
  });
}
