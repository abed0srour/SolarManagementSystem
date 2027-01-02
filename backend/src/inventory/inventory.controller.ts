import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { PartialType } from '@nestjs/swagger';
import { ArrayNotEmpty, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, MaxLength, Min, MinLength, NotEquals } from 'class-validator';
import { StockService } from './stock.service';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { requirePermission } from '../common/require-permission';
import { IsDateText } from '../common/input-rules';

class AdjustmentDto {
  @IsString()
  productId: string;

  @IsString()
  warehouseId: string;

  // Not @IsInt: stock is stored as a Decimal because metered goods (cable,
  // conduit) are counted in metres, so 12.5 is a legitimate adjustment.
  @IsNumber()
  @NotEquals(0)
  delta: number;

  @IsString()
  @MinLength(2)
  reason: string;

  /**
   * Cost of the units being added. Re-costs the product on the weighted average,
   * the same as a goods receipt. Only meaningful when `delta` is positive.
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  unitCost?: number;
}

class WriteOffDto {
  @IsString()
  productId: string;

  @IsString()
  warehouseId: string;

  @IsNumber()
  @Min(0.001)
  quantity: number;

  @IsString()
  @MinLength(2)
  reason: string;

  /** Required, and must have exactly `quantity` entries, for a serial-tracked product. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  serialNumbers?: string[];
}

class TransferDto {
  @IsString()
  productId: string;

  @IsString()
  fromWarehouseId: string;

  @IsString()
  toWarehouseId: string;

  @IsInt()
  quantity: number;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsArray()
  serialNumbers?: string[];
}

class MoveToProductDto {
  @IsString()
  fromProductId: string;

  @IsString()
  toProductId: string;

  @IsString()
  warehouseId: string;

  // Three decimals, as stock is kept: cable is counted in metres.
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  quantity: number;

  @IsString()
  @MinLength(2)
  @MaxLength(500)
  reason: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  serialNumbers?: string[];
}

class WarehouseDto {
  @IsString()
  @MinLength(1)
  name: string;

  @IsOptional()
  @IsString()
  address?: string;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

class UnitUpdateDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(18)
  serialNumber?: string;

  @IsOptional()
  @IsIn(['IN_STOCK', 'RESERVED', 'SOLD', 'RETURNED', 'DAMAGED', 'RETURNED_TO_SUPPLIER'])
  status?: any;

  @IsOptional()
  @IsDateText()
  manufactureDate?: string;

  @IsOptional()
  @IsString()
  warehouseId?: string;
}

class SerialContainerAddDto {
  @IsString()
  warehouseId: string;

  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  @MaxLength(18, { each: true })
  serialNumbers: string[];
}

/** An edit may send any part of the record, and is checked like a new one. */
class UpdateWarehouseDto extends PartialType(WarehouseDto, { skipNullProperties: false }) {
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

@Controller('inventory')
export class InventoryController {
  constructor(private stock: StockService) {}

  @Get('overview')
  overview(@Query() query: any) {
    return this.stock.stockOverview(query);
  }

  @Get('movements')
  movements(@Query() query: any) {
    return this.stock.movements(query);
  }

  @Post('adjust')
  adjust(@CurrentUser() user: AuthUser, @Body() dto: AdjustmentDto) {
    // A cost changes what the product is worth, which is the catalogue's business.
    if (dto.unitCost !== undefined) requirePermission(user, 'catalog.write');
    return this.stock.manualAdjustment(user.id, dto);
  }

  @Post('write-off')
  writeOff(@CurrentUser() user: AuthUser, @Body() dto: WriteOffDto) {
    return this.stock.writeOff(user.id, dto);
  }

  @Post('transfer')
  transfer(@CurrentUser() user: AuthUser, @Body() dto: TransferDto) {
    return this.stock.transfer(user.id, dto);
  }

  @Post('move-to-product')
  moveToProduct(@CurrentUser() user: AuthUser, @Body() dto: MoveToProductDto) {
    return this.stock.moveToProduct(user.id, dto);
  }

  @Get('warehouses')
  warehouses() {
    return this.stock.warehouses();
  }

  @Post('warehouses')
  createWarehouse(@CurrentUser() user: AuthUser, @Body() dto: WarehouseDto) {
    return this.stock.createWarehouse(user.id, dto);
  }

  @Patch('warehouses/:id')
  updateWarehouse(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateWarehouseDto) {
    return this.stock.updateWarehouse(user.id, id, dto);
  }

  @Get('warehouses/:id/usage')
  warehouseUsage(@Param('id') id: string) {
    return this.stock.warehouseUsageReport(id);
  }

  @Delete('warehouses/:id')
  removeWarehouse(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.stock.removeWarehouse(user.id, id);
  }

  @Post('warehouses/:id/restore')
  restoreWarehouse(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.stock.restoreWarehouse(user.id, id);
  }

  @Get('units')
  units(@Query() query: any) {
    return this.stock.units(query);
  }

  @Get('units/serial/:serial')
  lookupSerial(@Param('serial') serial: string) {
    return this.stock.lookupSerial(serial);
  }

  /** Products whose recorded serials do not match their stock quantity. */
  @Get('serial-drift')
  serialDrift(@Query() query: any) {
    return this.stock.serialDrift(query);
  }

  /** The serial container for one product, one group per warehouse. */
  @Get('products/:productId/serials')
  serialContainer(@Param('productId') productId: string) {
    return this.stock.serialContainer(productId);
  }

  @Post('products/:productId/serials')
  addSerials(
    @CurrentUser() user: AuthUser,
    @Param('productId') productId: string,
    @Body() dto: SerialContainerAddDto,
  ) {
    return this.stock.addSerials(user.id, { ...dto, productId });
  }

  @Delete('units/:id')
  removeSerial(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.stock.removeSerial(user.id, id);
  }

  @Patch('units/:id')
  updateUnit(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UnitUpdateDto) {
    return this.stock.updateUnit(user.id, id, dto);
  }
}
