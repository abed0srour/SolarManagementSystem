import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { Throttle, ThrottlerModule } from '@nestjs/throttler';
import type { AddressInfo } from 'net';
import { BackupController } from '../backup/backup.controller';
import { ReportsController } from '../reports/reports.controller';
import { HEAVY_LIMIT, THROTTLE_OPTIONS, UserThrottlerGuard } from './throttle';

@Controller('heavy')
class HeavyController {
  @Throttle(HEAVY_LIMIT)
  @Get()
  get() {
    return 'ok';
  }
}

/** Stands in for JwtAuthGuard: whoever the header names is signed in. */
class FakeAuthGuard {
  canActivate(context: { switchToHttp(): { getRequest(): any } }) {
    const request = context.switchToHttp().getRequest();
    if (request.headers['x-user']) request.user = { id: request.headers['x-user'] };
    return true;
  }
}

@Module({
  imports: [ThrottlerModule.forRoot(THROTTLE_OPTIONS)],
  controllers: [HeavyController],
  providers: [
    { provide: APP_GUARD, useClass: FakeAuthGuard },
    { provide: APP_GUARD, useClass: UserThrottlerGuard },
  ],
})
class TestModule {}

describe('request limits', () => {
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/heavy`;
  });
  afterAll(() => app.close());

  const as = (user: string) => fetch(url, { headers: { 'x-user': user } });

  it('counts each signed-in user separately, and says why it refused', async () => {
    for (let i = 0; i < 10; i++) expect((await as('one')).status).toBe(200);
    const refused = await as('one');
    expect(refused.status).toBe(429);
    expect((await refused.json()).message).toBe('Too many requests. Wait a minute and try again.');
    expect((await as('two')).status).toBe(200);
  });

  it('limits every backup, restore and export route', () => {
    const limit = (handler: object) => Reflect.getMetadata('THROTTLER:LIMITdefault', handler);
    const backup = BackupController.prototype;
    for (const route of [backup.run, backup.download, backup.csv, backup.restoreLocal, backup.undoRestore, backup.restoreUpload]) {
      expect(limit(route)).toBe(10);
    }
    expect(limit(ReportsController.prototype.export)).toBe(30);
  });
});
