import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  GoneException,
  Headers,
  NotFoundException,
  Param,
  Post,
  Res,
  ServiceUnavailableException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsBoolean, IsOptional } from 'class-validator';
import { timingSafeEqual } from 'crypto';
import type { Response } from 'express';
import { Public } from '../auth/public.decorator';
import { MAX_UPLOAD_BYTES } from '../common/image-file';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { LeaseInputError } from './core/lease';
import { FeedRequest, LeaseRequest, RowsRequestItem, SyncBatch } from './core/types';
import { cloudSyncEnabled, desktopMode, SyncService } from './sync.service';
import { FeedExpiredError } from './core/feed';

class KeepCloudDto {
  /** Also discard the later changes that depend on this group. */
  @IsOptional()
  @IsBoolean()
  later?: boolean;
}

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

  /** A picture added on a desktop, sent before the records that point at it. */
  @Post('file')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  file(@CurrentUser() user: AuthUser, @UploadedFile() file?: Express.Multer.File) {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    this.tenantOf(user);
    return this.sync.cloudFile(file?.originalname ?? '', file?.buffer);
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
      if (e instanceof FeedExpiredError) throw new GoneException(e.message);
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

  /** Reserve blocks of document numbers for a desktop; idempotent by requestId. */
  @Post('lease')
  async lease(@CurrentUser() user: AuthUser, @Body() body: LeaseRequest) {
    if (!cloudSyncEnabled()) throw new NotFoundException();
    try {
      return await this.sync.cloudLease(this.tenantOf(user), body);
    } catch (e) {
      if (e instanceof LeaseInputError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  /* Desktop side. 404 unless DESKTOP_MODE=1. */

  /**
   * Unsent-change count for the Electron shell's quit guard. The shell has no user token, so it proves
   * itself with a random per-launch secret (DESKTOP_CONTROL_TOKEN) that only it and this backend know.
   * Anything else, including a missing secret, gets the same 404 as a website build.
   */
  @Public()
  @Get('pending')
  async pending(@Headers('x-desktop-control') given?: string) {
    const want = process.env.DESKTOP_CONTROL_TOKEN;
    const a = Buffer.from(given ?? '');
    const b = Buffer.from(want ?? '');
    if (!desktopMode() || !want || a.length !== b.length || !timingSafeEqual(a, b)) throw new NotFoundException();
    return { pending: (await this.sync.status()).pending };
  }

  @Get('status')
  async status(@CurrentUser() user: AuthUser) {
    if (!desktopMode()) throw new NotFoundException();
    return { ...(await this.sync.status()), canSync: user.permissions?.includes('settings.write') ?? false };
  }

  @Post('run')
  async run(@CurrentUser() user: AuthUser, @Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    await this.sync.assertSameStore(user.tenantId);
    return this.sync.run(authorization);
  }

  @Post('bootstrap')
  async bootstrap(@CurrentUser() user: AuthUser, @Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    await this.sync.assertSameStore(user.tenantId);
    return this.sync.bootstrap(authorization);
  }

  @Post('pull')
  async pull(@CurrentUser() user: AuthUser, @Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    await this.sync.assertSameStore(user.tenantId);
    return this.sync.pull(authorization);
  }

  /** Back online / timer: ask for a sync. Debounced and single-flight; returns at once. */
  @Post('auto')
  async auto(@CurrentUser() user: AuthUser, @Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    await this.sync.assertSameStore(user.tenantId);
    return { state: this.sync.trigger(authorization) };
  }

  /** Conflicts: batches the cloud refused, with a field-by-field comparison against the cloud's current rows. */
  @Get('conflicts')
  async conflicts(@CurrentUser() user: AuthUser, @Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    await this.sync.assertSameStore(user.tenantId);
    return this.sync.listConflicts(authorization);
  }

  /** Discard the desktop's edit and take the cloud's rows. Never writes to the cloud. */
  @Post('conflicts/:id/keep-cloud')
  async keepCloud(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: KeepCloudDto,
    @Headers('authorization') authorization?: string,
  ) {
    if (!desktopMode()) throw new NotFoundException();
    await this.sync.assertSameStore(user.tenantId);
    const r = await this.sync.keepCloud(authorization, id, body?.later === true);
    if (r.status === 'HAS_LATER') throw new ConflictException('Later changes depend on this one. Refresh and confirm again');
    if (r.status === 'NOT_FOUND') throw new NotFoundException('No such conflict');
    if (r.status === 'OFFLINE') throw new ServiceUnavailableException('The cloud cannot be reached, so nothing was changed');
    return r;
  }

  /** Queue the batch again unchanged. */
  @Post('conflicts/:id/retry')
  async retryConflict(@CurrentUser() user: AuthUser, @Param('id') id: string, @Headers('authorization') authorization?: string) {
    if (!desktopMode()) throw new NotFoundException();
    await this.sync.assertSameStore(user.tenantId);
    const r = await this.sync.retryConflict(authorization, id);
    if (r.status === 'NOT_FOUND') throw new NotFoundException('No such conflict');
    return r;
  }

  /** The token's own tenant is the only one a batch may write to. Super admin has none and cannot sync. */
  private tenantOf(user: AuthUser): string {
    if (!user.tenantId) throw new ForbiddenException('Sync is only available to a store account');
    return user.tenantId;
  }
}
