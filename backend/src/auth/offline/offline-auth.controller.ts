import { BadRequestException, Body, Controller, Headers, HttpException, NotFoundException, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';
import { Public } from '../public.decorator';
import { AuthUser, CurrentUser } from '../user.decorator';
import { OfflineAuthService } from './offline-auth.service';
import { OfflineAuthError } from './offline-core';

class OfflineLoginDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(1) @MaxLength(1024) password!: string;
}
class EnrollDto {
  @IsString() @MinLength(1) @MaxLength(1024) password!: string;
}

/** Exists only inside the desktop app (DESKTOP_MODE=1); on the website every route here is a 404. */
@ApiTags('auth')
@Controller('auth/offline')
export class OfflineAuthController {
  constructor(private offline: OfflineAuthService) {}

  private only<T>(run: () => Promise<T>): Promise<T> {
    if (!this.offline.enabled) throw new NotFoundException();
    return run().catch((e) => {
      if (e instanceof OfflineAuthError) {
        throw new HttpException({ statusCode: e.status, message: e.message, code: e.code, retryAfterSeconds: e.retryAfterSeconds }, e.status);
      }
      throw e;
    });
  }

  /** Sign in with no internet: needs an account that was set up (enroll) on this device while online. */
  @Public()
  @Post('login')
  login(@Body() dto: OfflineLoginDto) {
    return this.only(() => this.offline.login(dto.email, dto.password));
  }

  /** Right after an online sign-in: remember this person on this device. The password is checked against Supabase. */
  @Post('enroll')
  enroll(@CurrentUser() user: AuthUser, @Body() dto: EnrollDto) {
    return this.only(() => this.offline.enroll(user, dto.password));
  }

  /** Another 4 hours for an offline session that has not lapsed. */
  @Post('renew')
  renew(@Headers('authorization') authorization?: string) {
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!this.offline.isOffline(token)) throw new BadRequestException('Only an offline session can be renewed this way');
    return this.only(() => this.offline.renew(token));
  }

  /** Check every remembered account with Supabase now (also done quietly after each sync). */
  @Post('revalidate')
  revalidate() {
    return this.only(() => this.offline.revalidateAll());
  }
}
