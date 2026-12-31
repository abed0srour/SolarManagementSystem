import { BadRequestException, Body, Controller, Get, Param, Patch, Put } from '@nestjs/common';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { SettingsService } from './settings.service';
import { AuthUser, CurrentUser } from '../auth/user.decorator';

/** The settings the screens save. The backup schedule has its own route. */
const SETTING_KEYS = ['company', 'finance', 'pdf_theme', 'serialFormat'];

class SequenceDto {
  @IsOptional()
  @IsString()
  @MaxLength(20)
  prefix?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  nextNumber?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  padding?: number;
}

@Controller('settings')
export class SettingsController {
  constructor(private service: SettingsService) {}

  @Get()
  getAll() {
    return this.service.getAll();
  }

  /** Open to every signed-in user; see `requiredPermission`. */
  @Get('company')
  company() {
    return this.service.company();
  }

  @Get('sequences')
  sequences() {
    return this.service.sequences();
  }

  @Patch('sequences/:id')
  updateSequence(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: SequenceDto) {
    return this.service.updateSequence(user.id, id, dto);
  }

  @Put(':key')
  set(@CurrentUser() user: AuthUser, @Param('key') key: string, @Body() value: any) {
    if (!SETTING_KEYS.includes(key)) throw new BadRequestException('Unknown setting');
    if (typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Unknown setting');
    return this.service.set(user.id, key, value);
  }
}
