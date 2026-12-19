import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, NotFoundException, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { FeedRequest, RowsRequestItem, SyncBatch } from './core/types';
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

  /** The store's data as one consistent NDJSON stream. Not wrapped in the usual { success, data } envelope. */
  @Get('snapshot')
  async snapshot(@CurrentUser() user: AuthUser, @Res() res: Response) {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    const stream = this.sync.cloudSnapshot(this.tenantOf(user));
    let aborted = false;
    res.on('close', () => {
      aborted = true; // the desktop went away: stop reading and release the database snapshot
    });
    try {
      res.status(200).setHeader('content-type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      for await (const line of stream) {
        if (aborted) break;
        if (!res.write(line)) await new Promise<void>((resolve) => res.once('drain', () => resolve()).once('close', () => resolve()));
      }
      if (!aborted) res.end();
    } catch (err) {
      // Mid-stream failure: cut the connection so the desktop sees a broken stream, never a clean end.
      if (res.headersSent) res.destroy();
      else throw err;
    } finally {
      await stream.return(undefined);
    }
  }

  @Post('feed')
  feed(@CurrentUser() user: AuthUser, @Body() body: FeedRequest) {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    if (!body || typeof body.cursor !== 'string') throw new BadRequestException('cursor is required');
    return this.sync.cloudFeed(this.tenantOf(user), body).catch((e: Error) => {
      throw new BadRequestException(e.message);
    });
  }

  @Post('rows')
  async rows(@CurrentUser() user: AuthUser, @Body() body: { items?: RowsRequestItem[] }) {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    if (!Array.isArray(body?.items)) throw new BadRequestException('items is required');
    try {
      return { rows: await this.sync.cloudRows(this.tenantOf(user), body.items) };
    } catch (e) {
      if (e instanceof ForbiddenException) throw e;
      throw new BadRequestException((e as Error).message);
    }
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

  @Post('bootstrap')
  bootstrap(@Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    return this.sync.bootstrap(authorization);
  }

  @Post('pull')
  pull(@Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    return this.sync.pull(authorization);
  }

  /** The token's own tenant is the only one a batch may write to. Super admin has none and cannot sync. */
  private tenantOf(user: AuthUser): string {
    if (!user.tenantId) throw new ForbiddenException('Sync is only available to a store account');
    return user.tenantId;
  }
}
