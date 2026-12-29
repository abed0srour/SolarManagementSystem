import { ConflictException } from '@nestjs/common';
import { createHash } from 'crypto';
import { round2 } from './calc';

/*
 * A screen gives each payment an id and sends the same one if it has to try
 * again. It becomes the payment's own id, so a retry after a lost reply cannot
 * record the money twice.
 */

/** One request can be split over several invoices: the id of each part, the first being the request's own. */
export function paymentPartId(requestId: string, part: number): string {
  if (part === 0) return requestId;
  const h = createHash('sha256').update(`${requestId}:${part}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Every id a request's parts can have. */
export const paymentPartIds = (requestId: string) => Array.from({ length: 50 }, (_, i) => paymentPartId(requestId, i));

/** A request id that was used before must be asking for the same thing. */
export function assertSameRequest(recorded: { amount: unknown; deletedAt: Date | null }[], amount: number, same: boolean): void {
  const total = round2(recorded.reduce((s, p) => s + Number(p.amount), 0));
  if (recorded.some((p) => p.deletedAt)) {
    throw new ConflictException(
      `A payment of ${total.toFixed(2)} from this screen was recorded and later deleted. Press again to record a new one.`,
    );
  }
  if (!same || total !== round2(amount)) {
    throw new ConflictException(
      `A payment of ${total.toFixed(2)} was already recorded from this screen. Check the balance, then press again if you meant to add another.`,
    );
  }
}

/**
 * Runs `record` unless this request was recorded already, including by an
 * identical request running at the same moment. `recorded` returns the answer
 * to give for a repeat, or null.
 */
export async function recordOnce<T>(recorded: () => Promise<T | null>, record: () => Promise<T>): Promise<T> {
  const before = await recorded();
  if (before) return before;
  try {
    return await record();
  } catch (err) {
    // The twin of this request may have got there first, which is why this one failed.
    const after = await recorded();
    if (after) return after;
    throw err;
  }
}
