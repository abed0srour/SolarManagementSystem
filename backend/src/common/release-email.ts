import { PrismaService } from '../prisma/prisma.service';
import { runUnscoped } from './tenant-context';

/**
 * A deleted account keeps its "User" row, for the history that names it, and so
 * keeps its email. It is renamed here so that the address can sign up again.
 */
export function releaseEmail(prisma: PrismaService, email: string) {
  return runUnscoped(async () => {
    const gone = await prisma.user.findMany({
      where: { email: { equals: email, mode: 'insensitive' }, deletedAt: { not: null } },
      select: { id: true },
    });
    for (const { id } of gone) await prisma.user.update({ where: { id }, data: { email: `deleted+${id}@deleted.invalid` } });
  });
}
