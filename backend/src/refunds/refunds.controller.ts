import { Body, Controller, Delete, ForbiddenException, Get, Param, Post, Query } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { IsArray, IsIn, IsInt, IsNumber, IsOptional, IsString, MaxLength, Min, ValidateNested, IsUUID } from 'class-validator';
import { canDecideRefunds, RefundsService } from './refunds.service';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { ItemCondition, RefundMethod, RefundReason } from '@prisma/client';

class ReturnItemDto {
  /** Absent for a custom item, which `description` names instead. */
  @IsOptional()
  @IsString()
  productId?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsInt()
  @Min(1)
  quantity: number;

  @IsNumber()
  @Min(0)
  unitPrice: number;

  @IsOptional()
  @IsIn(['RESELLABLE', 'DAMAGED'])
  condition?: ItemCondition;

  @IsOptional()
  @IsArray()
  serialNumbers?: string[];
}

export class RefundFromOrderDto {
  /** Made by the screen, so that a repeated request is recorded once. */
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsString()
  salesOrderId: string;

  @IsOptional()
  @IsIn(['DEFECTIVE', 'WRONG_ITEM', 'CHANGE_OF_MIND', 'OTHER'])
  reason?: RefundReason;

  @IsOptional()
  @IsIn(['CASH', 'STORE_CREDIT', 'EXCHANGE', 'SPLIT'])
  method?: RefundMethod;

  /** With SPLIT: how much of what is handed back should be store credit. */
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  creditAmount?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReturnItemDto)
  items: ReturnItemDto[];
}

export class RefundDto {
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsString()
  invoiceId: string;

  @IsOptional()
  @IsIn(['DEFECTIVE', 'WRONG_ITEM', 'CHANGE_OF_MIND', 'OTHER'])
  reason?: RefundReason;

  @IsOptional()
  @IsIn(['CASH', 'STORE_CREDIT', 'EXCHANGE', 'SPLIT'])
  method?: RefundMethod;

  /** With SPLIT: how much of what is handed back should be store credit. */
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  creditAmount?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReturnItemDto)
  items: ReturnItemDto[];
}

class CompleteDto {
  @IsString()
  warehouseId: string;
}

export class RejectDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  reason?: string;
}

function assertCanDecide(user: AuthUser) {
  if (!canDecideRefunds(user.role)) throw new ForbiddenException('Only an admin or manager can do this to a refund');
}

@Controller('refunds')
export class RefundsController {
  constructor(private service: RefundsService) {}

  @Get()
  findAll(@Query() query: any) {
    return this.service.findAll(query);
  }

  @Get('preview')
  preview(@Query() query: any) {
    return this.service.preview(query);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: RefundDto) {
    return this.service.create(user.id, dto);
  }

  @Post('from-order')
  createFromOrder(@CurrentUser() user: AuthUser, @Body() dto: RefundFromOrderDto) {
    return this.service.createFromOrder(user.id, user.role, dto);
  }

  @Post(':id/approve')
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    assertCanDecide(user);
    return this.service.approve(user.id, id);
  }

  @Post(':id/reject')
  reject(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: RejectDto) {
    assertCanDecide(user);
    return this.service.reject(user.id, id, dto.reason);
  }

  @Post(':id/complete')
  complete(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: CompleteDto) {
    return this.service.complete(user.id, id, dto.warehouseId);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    assertCanDecide(user);
    return this.service.remove(user.id, id);
  }

  @Post(':id/restore')
  restore(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    assertCanDecide(user);
    return this.service.restore(user.id, id);
  }
}
