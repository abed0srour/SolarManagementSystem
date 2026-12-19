import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, NotFoundException, Post } from '@nestjs/common';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { SyncBatch } from './core/types';
import { cloudSyncEnabled, desktopMode, SyncService } from './sync.service';

@Controller('sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  /* Cloud side. 404 unless SYNC_CLOUD_ENABLED=1. */

  @Get('schema')
  async schema() {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    return { fingerprint: await this.sync.cloudSchema() };
  }

  @Post('applied')
  async applied(@CurrentUser() user: AuthUser, @Body() body: { ids?: string[] }) {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    const tenantId = this.tenantOf(user);
    return { applied: await this.sync.cloudApplied(tenantId, Array.isArray(body?.ids) ? body.ids : []) };
  }

  @Post('push')
  push(@CurrentUser() user: AuthUser, @Body() batch: SyncBatch) {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    if (!batch?.id || !Array.isArray(batch.changes)) throw new BadRequestException('Not a sync batch');
    return this.sync.cloudPush(this.tenantOf(user), batch);
  }

  /* Desktop side. 404 unless DESKTOP_MODE=1. */

  @Get('status')
  status() {
    if (!desktopMode()) throw new NotFoundException();
    return this.sync.status();
  }

  @Post('run')
  run(@Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    return this.sync.run(authorization);
  }

  /** The token's own tenant is the only one a batch may write to. Super admin has none and cannot sync. */
  private tenantOf(user: AuthUser): string {
    if (!user.tenantId) throw new ForbiddenException('Sync is only available to a store account');
    return user.tenantId;
  }
}
