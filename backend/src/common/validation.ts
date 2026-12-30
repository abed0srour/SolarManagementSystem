import type { ValidationPipeOptions } from '@nestjs/common';

/**
 * How every request body is checked: fields a type does not declare are
 * dropped, and declared ones must pass their rules. This only happens when the
 * body's type is a class; `Partial<X>`, `any` and inline shapes go through as
 * sent, which `request-checks.spec.ts` refuses.
 */
export const VALIDATION_OPTIONS: ValidationPipeOptions = {
  whitelist: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
};
