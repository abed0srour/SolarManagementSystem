import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { IsNumber, IsOptional, IsString, IsUUID, Min } from 'class-validator';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { DayCloseService } from './day-close.service';

class CloseDto {
  @IsOptional()
  @IsString()
  day?: string;

  @IsNumber()
  @Min(0)
  openingCash: number;

  @IsNumber()
  @Min(0)
  countedCash: number;

  @IsOptional()
  @IsString()
  note?: string;
}

class MovementDto {
  @IsUUID()
  requestId: string;

  @IsOptional()
  @IsString()
  day?: string;

  /** Positive into the drawer, negative out of it. */
  @IsNumber()
  amount: number;

  @IsOptional()
  @IsString()
  note?: string;
}

@Controller('day-close')
export class DayCloseController {
  constructor(private service: DayCloseService) {}

  @Get()
  get(@Query('day') day?: string) {
    return this.service.get(day);
  }

  @Post()
  save(@CurrentUser() user: AuthUser, @Body() dto: CloseDto) {
    return this.service.save(user.id, dto);
  }

  @Post('movements')
  addMovement(@CurrentUser() user: AuthUser, @Body() dto: MovementDto) {
    return this.service.addMovement(user.id, dto);
  }

  @Delete('movements/:id')
  removeMovement(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.removeMovement(user.id, id);
  }
}
