import type { NextFunction, Request, Response } from 'express';
import { isServerless } from './runtime';

/**
 * Allowed browser origins: CORS_ORIGINS, comma-separated.
 *
 * Unset, any origin is reflected locally, which is convenient, and none on the
 * hosted API, so that losing the setting closes the API rather than opening it.
 */
export function corsOrigins(): string[] | boolean {
  const configured = process.env.CORS_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean);
  return configured?.length ? configured : !isServerless();
}

/**
 * CORS only stops another page reading the reply; a plain form post still arrives. On the desktop,
 * where this server listens on the person's own PC, a request from any other page is turned away.
 */
export function refuseOtherPages(allowed: string[] | boolean) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (!Array.isArray(allowed) || !origin || allowed.includes(origin)) return next();
    res.status(403).json({ statusCode: 403, message: 'This request came from another website' });
  };
}
