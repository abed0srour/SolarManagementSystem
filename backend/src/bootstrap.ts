import './common/env';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import compression from 'compression';
import { join } from 'path';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/http-exception.filter';
import { VALIDATION_OPTIONS } from './common/validation';
import { QueryRulesPipe } from './common/input-rules';
import { ResponseInterceptor } from './common/response.interceptor';
import { isServerless } from './common/runtime';
import { corsOrigins, refuseOtherPages } from './common/cors';
import { tenantContextMiddleware } from './common/tenant-context.middleware';
import { useSyncBodyLimit } from './sync/sync-body-limit';
import { blockWritesWhileDownloading } from './sync/loading-guard';

/**
 * Builds the configured Nest application without starting a listener.
 *
 * Shared by the local server (`main.ts`, which calls `listen`) and the
 * serverless handler (`api/index.ts`, which hands the Express instance to the
 * platform). Keeping one factory means the two deployments cannot drift apart
 * in middleware, validation or error handling — a class of bug that only ever
 * shows up in production.
 */
export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // The platform captures stdout; verbose Nest boot logs on every cold start
    // are noise, but warnings and errors still matter.
    logger: isServerless() ? ['error', 'warn', 'log'] : undefined,
  });
  /*
   * First in the chain, deliberately. Everything downstream -- guards, the
   * controller, every service it calls -- runs inside this context, and the
   * Prisma extension refuses any tenant-scoped query issued outside one.
   */
  app.use(tenantContextMiddleware);
  // Behind the platform's proxy the caller's address is the one it forwards.
  if (isServerless()) app.set('trust proxy', 1);
  app.setGlobalPrefix('api');
  if (process.env.DESKTOP_MODE === '1') app.use(refuseOtherPages(corsOrigins()));
  app.enableCors({ origin: corsOrigins(), credentials: true });
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(compression());
  app.use(blockWritesWhileDownloading);
  useSyncBodyLimit(app);
  app.useGlobalPipes(new QueryRulesPipe(), new ValidationPipe(VALIDATION_OPTIONS));
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());

  // Uploaded files are served off disk only in development. In production they
  // live in blob storage and are fetched from their own absolute URLs, so there
  // is no local directory to expose.
  if (!isServerless()) {
    app.useStaticAssets(join(process.cwd(), 'uploads'), {
      prefix: '/api/uploads/',
      // An uploaded file is only ever a picture or a download: nothing in it may run.
      setHeaders: (res) => res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox"),
    });
  }

  // The route list is for whoever is developing, not for the public internet.
  if (!isServerless()) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Fagot Systems API')
      .setDescription('REST API for the solar equipment retail store management system')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document, { swaggerOptions: { persistAuthorization: true } });
  }

  return app;
}

export type { INestApplication };
