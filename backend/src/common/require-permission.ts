import { ForbiddenException } from '@nestjs/common';
import { AuthUser } from '../auth/user.decorator';

/** For an action that needs more than its route's own module, such as paying out money. */
export function requirePermission(user: AuthUser, permission: string) {
  if (!user.permissions?.includes(permission)) throw new ForbiddenException(`Your role does not allow this (${permission})`);
}
