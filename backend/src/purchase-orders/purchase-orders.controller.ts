import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { Response } from 'express';
import { Type } from 'class-transformer';
import { ArrayNotEmpty, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsPositive, IsString, IsUUID, Min, ValidateNested } from 'class-validator';
import { PurchaseOrdersService } from './purchase-orders.service';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { requirePermission } from '../common/require-permission';
import { IsDateText } from '../common/input-rules';
import { PurchaseOrderStatus } from '@prisma/client';

class PoItemDto {
  @IsString()
  productId: string;

  @IsInt()
  @Min(1)
  quantity: number;

  @IsNumber()
  @Min(0)
  unitCost: number;
}

export class PurchaseOrderDto {
  @IsString()
  supplierId: string;

  @IsString()
  warehouseId: string;

  @IsOptional()
  @IsIn(['DRAFT', 'SENT'])
  status?: PurchaseOrderStatus;

  @IsOptional()
  @IsDateText()
  expectedDelivery?: string;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  exchangeRate?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  hasDeliveryCost?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  deliveryCost?: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PoItemDto)
  items: PoItemDto[];
}

export class UpdatePurchaseOrderDto extends PurchaseOrderDto {
  @IsOptional()
  @IsString()
  declare supplierId: string;

  @IsOptional()
  @IsString()
  declare warehouseId: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PoItemDto)
  declare items: PoItemDto[];
}

class ReceiveLineDto {
  @IsString()
  productId: string;

  @IsInt()
  @Min(1)
  quantity: number;

  @IsOptional()
  @IsArray()
  serialNumbers?: string[];

  @IsOptional()
  @IsDateText()
  manufactureDate?: string;
}

class ReceiveDto {
  /** Sent again unchanged on a retry, so the delivery is recorded once. */
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsArray()
  @ArrayNotEmpty({ message: 'Add at least one line' })
  @ValidateNested({ each: true })
  @Type(() => ReceiveLineDto)
  lines: ReceiveLineDto[];

  @IsOptional()
  @IsString()
  notes?: string;
}

class StatusDto {
  @IsIn(['DRAFT', 'SENT', 'CLOSED', 'CANCELLED'])
  status: string;
}

class PayDto {
  /** Sent again unchanged on a retry, so the payment is recorded once. */
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsNumber()
  @Min(0.01)
  amount: number;

  @IsIn(['CASH', 'WHISH', 'OMT'])
  method: string;

  @IsOptional()
  @IsString()
  reference?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsDateText()
  paymentDate?: string;
}

@Controller('purchase-orders')
export class PurchaseOrdersController {
  constructor(
    private service: PurchaseOrdersService,
    private pdfService: InvoicePdfService,
  ) {}

  @Get()
  findAll(@Query() query: any) {
    return this.service.findAll(query);
  }

  @Get(':id/pdf')
  @Header('Content-Type', 'application/pdf')
  async pdf(@Param('id') id: string, @Res() res: Response) {
    const bytes = await this.pdfService.purchaseOrder(id);
    res.setHeader('Content-Disposition', `inline; filename=purchase-order-${id}.pdf`);
    res.send(Buffer.from(bytes));
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Get(':id/usage')
  usage(@Param('id') id: string) {
    return this.service.usage(id);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: PurchaseOrderDto) {
    return this.service.create(user.id, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdatePurchaseOrderDto) {
    return this.service.update(user.id, id, dto);
  }

  @Post(':id/receive')
  receive(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: ReceiveDto) {
    return this.service.receive(user.id, id, dto);
  }

  @Post(':id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.cancel(user.id, id);
  }

  @Post(':id/status')
  setStatus(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: StatusDto) {
    return this.service.setStatus(user.id, id, dto.status);
  }

  @Post(':id/pay')
  pay(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: PayDto) {
    requirePermission(user, 'finance.write');
    return this.service.pay(user.id, id, dto);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.remove(user.id, id);
  }

  @Post(':id/restore')
  restore(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.restore(user.id, id);
  }
}
