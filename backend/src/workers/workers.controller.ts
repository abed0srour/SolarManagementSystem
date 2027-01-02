import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { IsDateString, IsEmail, IsIn, IsNumber, IsOptional, IsString, Max, Min, MinLength, ValidateIf } from 'class-validator';
import { WorkersService } from './workers.service';
import { AuthUser, CurrentUser } from '../auth/user.decorator';
import { IsDateText } from '../common/input-rules';
import { AttendanceStatus, PayBasis, PayPeriod } from '@prisma/client';

export class WorkerDto {
  @IsOptional() @IsString() code?: string;
  @IsString() @MinLength(1) name: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @ValidateIf((_, v) => v !== '') @IsEmail({}, { message: 'Enter a valid email address' }) email?: string;
  @IsOptional() @IsString() jobTitle?: string;
  @IsOptional() @IsIn(['DAILY', 'HOURLY']) payBasis?: PayBasis;
  @IsOptional() @IsNumber() @Min(0) dailyRate?: number;
  @IsOptional() @IsNumber() @Min(0) hourlyRate?: number;
  @IsOptional() @IsNumber() @Min(0) expectedHoursPerDay?: number;
  @IsOptional() @IsNumber() @Min(0) lateDeductionPerHour?: number;
  @IsOptional() @IsIn(['WEEKLY', 'MONTHLY']) payPeriod?: PayPeriod;
  @IsOptional() @IsDateText() hiredOn?: string;
  @IsOptional() @IsString() notes?: string;
}

export class UpdateWorkerDto extends WorkerDto {
  @IsOptional() @IsString() declare name: string;
  /** The first day a change of pay applies to. */
  @IsOptional() @IsDateText() payFrom?: string;
}

export class AttendanceDto {
  @IsDateString({}, { message: 'Enter a valid date' }) date: string;
  @IsOptional() @IsIn(['PRESENT', 'ABSENT', 'LEAVE', 'HOLIDAY']) status?: AttendanceStatus;
  @IsOptional() @IsNumber() @Min(0) @Max(24, { message: 'A day has 24 hours' }) hoursWorked?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(24, { message: 'A day has 24 hours' }) lateHours?: number;
  @IsOptional() @IsNumber() @Min(0, { message: 'A bonus or deduction cannot be negative' }) bonus?: number;
  @IsOptional() @IsNumber() @Min(0, { message: 'A bonus or deduction cannot be negative' }) deduction?: number;
  @IsOptional() @IsString() notes?: string;
}

@Controller('workers')
export class WorkersController {
  constructor(private service: WorkersService) {}

  @Get()
  findAll(@Query() query: any) {
    return this.service.findAll(query);
  }

  /** Settlement run across all workers. Must sit above `:id`. */
  @Get('payroll-summary')
  payrollSummary(@Query('from') from: string, @Query('to') to: string, @Query('payPeriod') payPeriod?: string) {
    return this.service.payrollSummary(from, to, payPeriod);
  }

  @Get(':id/usage')
  usage(@Param('id') id: string) {
    return this.service.usage(id);
  }

  @Get(':id/attendance')
  attendance(@Param('id') id: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.service.attendance(id, from, to);
  }

  @Get(':id/payroll')
  payroll(@Param('id') id: string, @Query('from') from: string, @Query('to') to: string) {
    return this.service.payroll(id, from, to);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: WorkerDto) {
    return this.service.create(user.id, dto);
  }

  @Post(':id/attendance')
  logAttendance(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: AttendanceDto) {
    return this.service.logAttendance(user.id, id, dto);
  }

  @Delete('attendance/:entryId')
  removeAttendance(@CurrentUser() user: AuthUser, @Param('entryId') entryId: string) {
    return this.service.removeAttendance(user.id, entryId);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateWorkerDto) {
    return this.service.update(user.id, id, dto);
  }

  @Post(':id/restore')
  restore(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.restore(user.id, id);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.remove(user.id, id);
  }
}
