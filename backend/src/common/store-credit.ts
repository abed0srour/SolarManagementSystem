import { BadRequestException } from '@nestjs/common';
import { Prisma, StoreCreditSource } from '@prisma/client';
import { round2 } from './calc';

/**
 * The only way a client's store credit changes: the balance and the line of
 * history that explains it are written together. A positive amount adds credit.
 */
export async function moveStoreCredit(
  tx: Prisma.TransactionClient,
  move: {
    clientId: string;
    amount: number;
    source: StoreCreditSource;
    paymentId?: string | null;
    refundId?: string | null;
    salesOrderId?: string | null;
    note?: string;
    userId?: string;
  },
) {
  const amount = round2(move.amount);
  if (!amount) return;
  // Taken only if it is still there, so the balance cannot go below zero.
  const moved = await tx.client.updateMany({
    where: { id: move.clientId, ...(amount < 0 && { storeCredit: { gte: -amount } }) },
    data: { storeCredit: { increment: amount } },
  });
  if (!moved.count) {
    throw new BadRequestException(amount < 0 ? 'Insufficient store credit' : 'Client not found');
  }
  await tx.storeCreditEntry.create({
    data: {
      clientId: move.clientId,
      amount,
      source: move.source,
      paymentId: move.paymentId ?? null,
      refundId: move.refundId ?? null,
      salesOrderId: move.salesOrderId ?? null,
      note: move.note,
      createdById: move.userId,
    },
  });
}
