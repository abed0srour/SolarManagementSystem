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
