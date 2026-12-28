import { BadRequestException, ForbiddenException } from '@nestjs/common';

/**
 * Custom items: order lines typed by hand, with no product behind them.
 *
 * They never enter the catalogue and never move stock. Their name is what a
 * refund identifies them by, so it has to be unique within an order.
 */

export interface CustomLineInput {
  productId?: string | null;
  isComposite?: boolean;
  description?: string | null;
  costPrice?: unknown;
}

const ALLOWED_ROLES = ['ADMIN', 'MANAGER'];

export const isCustomLine = (line: CustomLineInput): boolean => !line.productId && !line.isComposite;

const signature = (line: CustomLineInput): string => {
  const cost = line.costPrice === undefined || line.costPrice === null ? '' : String(Number(line.costPrice));
  return `${line.description?.trim() ?? ''}\u0000${cost}`;
};

/**
 * Refuse custom lines that are unnamed, repeated, or not this user's to add.
 *
 * Only an admin or manager may introduce one, or change its name or cost.
 * Anyone who can edit the order may keep the ones already on it, so a cashier
 * is not locked out of an open order because a manager added something to it.
 */
export function assertCustomLines(items: CustomLineInput[], role: string, existing: CustomLineInput[] = []): void {
  const kept = new Set(existing.filter(isCustomLine).map(signature));
  const names = new Set<string>();

  for (const line of items.filter(isCustomLine)) {
    const name = line.description?.trim();
    if (!name) throw new BadRequestException('A custom item needs a name');
    const key = name.toLowerCase();
    if (names.has(key)) {
      throw new BadRequestException(`"${name}" is on this order twice — change one line's quantity instead`);
    }
    names.add(key);

    if (kept.has(signature(line))) continue;
    if (!ALLOWED_ROLES.includes(role)) {
      throw new ForbiddenException('Only an admin or manager can add or change a custom item');
    }
    if (line.costPrice === undefined || line.costPrice === null) {
      throw new BadRequestException(`Enter a cost price for "${name}" (0 if it cost nothing)`);
    }
  }
}
