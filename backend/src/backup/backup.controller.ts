import { BadRequestException, Body, Controller, Get, Post, Put, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { HEAVY_LIMIT } from '../common/throttle';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { IsBoolean, IsInt, IsOptional, Max, Min, ValidateIf } from 'class-validator';
import { BackupService } from './backup.service';
import { AuthUser, CurrentUser } from '../auth/user.decorator';

class ScheduleDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** null means every day. @IsOptional() lets it through, @IsInt guards a value. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(6)
  dayOfWeek?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(23)
  hour?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(59)
  minute?: number;
}

/** A header may only hold plain characters, so an Arabic store name goes in the encoded form. */
export function attachment(store: string, rest: string) {
  return `attachment; filename="${rest}"; filename*=UTF-8''${encodeURIComponent(`${store}-${rest}`)}`;
}

@Controller('backup')
export class BackupController {
  constructor(private service: BackupService) {}

  @Get('status')
  status() {
    return this.service.status();
  }

  @Put('schedule')
  setSchedule(@CurrentUser() user: AuthUser, @Body() dto: ScheduleDto) {
    return this.service.setSchedule(user.id, dto);
  }

  @Throttle(HEAVY_LIMIT)
  @Post('run')
  run(@CurrentUser() user: AuthUser) {
    return this.service.run(user.id);
  }

  @Throttle(HEAVY_LIMIT)
  @Get('download')
  async download(@Res() res: Response) {
    const body = await this.service.downloadBody();
    const companyName = await this.service.getCompanyName();
    const safeName = (companyName || 'Store').trim().replace(/[\s/\\?%*:|"<>]+/g, '-').replace(/-+/g, '-');
    const dateStr = new Date().toISOString().slice(0, 10);
    res.set({
      'Content-Type': 'application/gzip',
      'Content-Disposition': attachment(safeName, `backup-${dateStr}.json.gz`),
      'Content-Length': String(body.length),
    });
    res.end(body);
  }

  /** Every table as CSV in one zip */
  @Throttle(HEAVY_LIMIT)
  @Get('csv')
  async csv(@Res() res: Response) {
    const body = await this.service.csvExport();
    const companyName = await this.service.getCompanyName();
    const safeName = (companyName || 'Store').trim().replace(/[\s/\\?%*:|"<>]+/g, '-').replace(/-+/g, '-');
    const dateStr = new Date().toISOString().slice(0, 10);
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': attachment(safeName, `backup-${dateStr}.zip`),
      'Content-Length': String(body.length),
    });
    res.end(body);
  }

  @Throttle(HEAVY_LIMIT)
  @Post('restore/local')
  restoreLocal(@CurrentUser() user: AuthUser) {
    return this.service.restoreFromLocal(user.id);
  }

  @Throttle(HEAVY_LIMIT)
  @Post('restore/undo')
  undoRestore(@CurrentUser() user: AuthUser) {
    return this.service.undoRestore(user.id);
  }

  @Throttle(HEAVY_LIMIT)
  @Post('restore/upload')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } }))
  restoreUpload(@CurrentUser() user: AuthUser, @UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file uploaded');
    return this.service.restoreFromBuffer(user.id, file.buffer);
  }
}
