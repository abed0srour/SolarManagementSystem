import { Global, Module } from '@nestjs/common';
import { NumberingService } from './numbering.service';
import { AuditService } from './audit.service';
import { StorageService } from './storage';
import { TenantSweepService } from './tenant-sweep.service';

@Global()
@Module({
  providers: [NumberingService, AuditService, StorageService, TenantSweepService],
  exports: [NumberingService, AuditService, StorageService, TenantSweepService],
})
export class CommonModule {}
