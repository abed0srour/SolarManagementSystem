import { Module } from '@nestjs/common';
import { ReportsModule } from '../reports/reports.module';
import { DayCloseController } from './day-close.controller';
import { DayCloseService } from './day-close.service';

@Module({
  imports: [ReportsModule],
  controllers: [DayCloseController],
  providers: [DayCloseService],
})
export class DayCloseModule {}
