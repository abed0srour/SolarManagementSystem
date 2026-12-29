import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt.guard';
import { PermissionsGuard } from './permissions.guard';
import { SupabaseTokenService } from './supabase-token.service';
import { AccountStatusService } from './account-status.service';
import { SupabaseAdminService } from './supabase-admin.service';
import { OfflineAuthController } from './offline/offline-auth.controller';
import { OfflineAuthService } from './offline/offline-auth.service';

@Global()
@Module({
  controllers: [AuthController, OfflineAuthController],
  providers: [
    AuthService,
    SupabaseTokenService,
    AccountStatusService,
    SupabaseAdminService,
    OfflineAuthService,
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Registered after JwtAuthGuard so request.user is populated when it runs.
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
  exports: [SupabaseTokenService, SupabaseAdminService, OfflineAuthService],
})
export class AuthModule {}
