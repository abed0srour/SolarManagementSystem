import { Controller, Delete, ForbiddenException, Get, Param, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { visibleTypes } from './visible-types';
import { NotificationsService } from './notifications.service';

@Controller('notifications')
export class NotificationsController {
  constructor(private service: NotificationsService) {}

  @Get()
  findAll(@CurrentUser() user: AuthUser, @Query() query: any) {
    return this.service.findAll(query, visibleTypes(user.permissions));
  }

  @Post('read-all')
  markAllRead(@CurrentUser() user: AuthUser) {
    return this.service.markAllRead(visibleTypes(user.permissions));
  }

  @Post(':id/read')
  markRead(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.markRead(id, visibleTypes(user.permissions));
  }

  @Post('clear-all')
  clearAllPost(@CurrentUser() user: AuthUser) {
    return this.clearAll(user);
  }

  @Delete('clear-all')
  clearAllDelete(@CurrentUser() user: AuthUser) {
    return this.clearAll(user);
  }

  @Delete(':id')
  deleteNotification(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    assertAdmin(user);
    return this.service.deleteNotification(id);
  }

  private clearAll(user: AuthUser) {
    assertAdmin(user);
    return this.service.clearAll();
  }
}

/** Notifications are shared by the store, so one person cannot remove them for everyone. */
function assertAdmin(user: AuthUser) {
  if (user.role !== 'ADMIN') throw new ForbiddenException('Only the store admin can delete notifications');
}
