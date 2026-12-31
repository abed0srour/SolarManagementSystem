import type { NextFunction, Request, Response } from 'express';

export const DOWNLOADING = "The store's data is being downloaded. Try again in a moment.";

let downloading = false;
export const setDownloading = (value: boolean) => {
  downloading = value;
};

/** Signing in, asking for a sync and asking for the download itself stay possible. */
const STILL_ALLOWED = /^\/api\/(auth\/|sync\/(auto|bootstrap)(\?|$))/;

/**
 * While the desktop replaces its copy of the store, nothing is saved: it would
 * be entered against records that are about to be swapped out.
 */
export function blockWritesWhileDownloading(req: Request, res: Response, next: NextFunction) {
  if (!downloading || ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || STILL_ALLOWED.test(req.originalUrl)) return next();
  res.status(503).json({ statusCode: 503, message: DOWNLOADING, path: req.originalUrl, timestamp: new Date().toISOString() });
}
