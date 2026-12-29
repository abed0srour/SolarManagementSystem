import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomInt } from 'crypto';

/**
 * Digits and capitals minus the pairs that get misread off a printed receipt,
 * 0/O and 1/I/L. The customer reads the code aloud or the warehouse types it.
 */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * Short, unique code printed on the receipt as the scanner-free fallback.
 * Checked against the unique index, so a customer can never arrive with a
 * code that resolves to someone else's order.
 */
export async function generatePickupCode(tx: Prisma.TransactionClient, length = 8): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const taken = await tx.salesOrder.findFirst({ where: { pickupCode: code }, select: { id: true } });
    if (!taken) return code;
  }
  throw new BadRequestException('Could not generate a pickup code, please try again');
}
