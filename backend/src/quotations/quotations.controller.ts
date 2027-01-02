import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { Response } from 'express';
import { Type } from 'class-transformer';
import { IsArray, IsIn, IsInt, IsNumber, IsOptional, IsString, ValidateNested } from 'class-validator';
import { QuotationsService } from './quotations.service';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { LineItemDto } from '../common/line-item.dto';
import { IsDateText, IsDocumentDiscount } from '../common/input-rules';
import { DiscountType, QuotationStatus } from '@prisma/client';

export class QuotationDto {
  @IsString()
  clientId: string;

  @IsOptional()
  @IsIn(['DRAFT', 'SENT', 'ACCEPTED', 'EXPIRED', 'CANCELLED'])
  status?: QuotationStatus;

  @IsOptional()
  @IsDateText()
  validUntil?: string;

  @IsOptional()
  @IsIn(['PERCENT', 'FIXED'])
  discountType?: DiscountType;

  @IsOptional()
  @IsNumber()
  @IsDocumentDiscount()
  discountValue?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LineItemDto)
  items: LineItemDto[];
}

export class UpdateQuotationDto extends QuotationDto {
  @IsOptional()
  @IsString()
  declare clientId: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LineItemDto)
  declare items: LineItemDto[];
}

class ConvertDto {
  @IsString()
  warehouseId: string;
}

@Controller('quotations')
export class QuotationsController {
  constructor(
    private service: QuotationsService,
    private pdfService: InvoicePdfService,
  ) {}

  @Get()
  findAll(@Query() query: any) {
    return this.service.findAll(query);
  }

  @Get(':id/pdf')
  @Header('Content-Type', 'application/pdf')
  async pdf(@Param('id') id: string, @Res() res: Response) {
    const bytes = await this.pdfService.quotation(id);
    res.setHeader('Content-Disposition', `inline; filename=quotation-${id}.pdf`);
    res.send(Buffer.from(bytes));
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: QuotationDto) {
    return this.service.create(user.id, dto, user.role);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateQuotationDto) {
    return this.service.update(user.id, id, dto, user.role);
  }

  @Post(':id/convert')
  convert(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: ConvertDto) {
    return this.service.convertToOrder(user.id, id, dto.warehouseId);
  }

  @Get(':id/usage')
  usage(@Param('id') id: string) {
    return this.service.usage(id);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.remove(user.id, id);
  }

  /** Bring an archived record back into the active list. */
  @Post(':id/restore')
  restore(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.restore(user.id, id);
  }
}
