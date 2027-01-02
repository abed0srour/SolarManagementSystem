import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import type { Response } from 'express';
import { ClientsService } from './clients.service';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { ClientTier, ClientType } from '@prisma/client';

class AddressDto {
  @IsOptional()
  @IsString()
  label?: string;

  @IsString()
  @MinLength(1)
  line1: string;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsBoolean()
  isBilling?: boolean;

  @IsOptional()
  @IsBoolean()
  isInstallation?: boolean;
}

export class ClientDto {
  @IsString()
  @MinLength(1)
  name: string;

  @IsOptional()
  @IsIn(['INDIVIDUAL', 'BUSINESS'])
  type?: ClientType;

  @IsOptional()
  @IsIn(['RETAIL', 'WHOLESALE', 'INSTALLER'])
  tier?: ClientTier;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  taxNumber?: string;

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'The credit limit cannot be negative' })
  creditLimit?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AddressDto)
  addresses?: AddressDto[];
}

/** An edit may send any part of the record, and is checked like a new one. */
export class UpdateClientDto extends PartialType(ClientDto, { skipNullProperties: false }) {}

@Controller('clients')
export class ClientsController {
  constructor(private service: ClientsService) {}

  @Get()
  findAll(@Query() query: any) {
    return this.service.findAll(query);
  }

  @Get(':id/brief')
  brief(@Param('id') id: string) {
    return this.service.brief(id);
  }

  /** Tells the confirm dialog whether Delete or Archive applies. */
  @Get(':id/usage')
  usage(@Param('id') id: string) {
    return this.service.usage(id);
  }

  /** Aggregated ledger data for statement of account. */
  @Get(':id/statement')
  statement(
    @Param('id') id: string,
    @Query('mode') mode?: 'FULL' | 'PAYMENTS',
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    return this.service.getStatementData(id, {
      mode: mode || 'FULL',
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
    });
  }

  /** Downloadable / printable PDF statement of account. */
  @Get(':id/statement-pdf')
  @Header('Content-Type', 'application/pdf')
  async statementPdf(
    @Param('id') id: string,
    @Query('mode') mode: 'FULL' | 'PAYMENTS' = 'FULL',
    @Query('startDate') startDate: string | undefined,
    @Query('endDate') endDate: string | undefined,
    @Res() res: Response,
  ) {
    const bytes = await this.service.generateStatementPdf(id, {
      mode: mode || 'FULL',
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
    });
    res.setHeader('Content-Disposition', `inline; filename=statement-${id}.pdf`);
    res.end(Buffer.from(bytes));
  }

  /** `from`/`to` scope the history lists; lifetime value and balance are whole. */
  @Get(':id')
  findOne(@Param('id') id: string, @Query() query: any) {
    return this.service.findOne(id, { from: query.from, to: query.to });
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: ClientDto) {
    return this.service.create(user.id, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateClientDto) {
    return this.service.update(user.id, id, dto);
  }

  /** Bring an archived record back into the active list. */
  @Post(':id/restore')
  restore(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.restore(user.id, id);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.remove(user.id, id);
  }
}

