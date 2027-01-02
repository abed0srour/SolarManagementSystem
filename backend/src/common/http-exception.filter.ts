import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Response, Request } from 'express';

/** Normalizes every error (including Prisma errors) into a consistent JSON envelope. */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      message = typeof body === 'string' ? body : ((body as any).message ?? exception.message);
    } else if ((exception as Error)?.message?.includes('cross_store_link')) {
      // Raised by the database when a request names another store's record.
      status = HttpStatus.BAD_REQUEST;
      message = 'A linked record was not found in your store';
    } else if (exception instanceof Prisma.PrismaClientValidationError) {
      // A value of the wrong kind, such as a status that does not exist.
      status = HttpStatus.BAD_REQUEST;
      message = 'Some of what was sent is not valid';
      this.logger.warn(`Refused by the database client: ${request.method} ${request.url}`);
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') {
        status = HttpStatus.CONFLICT;
        message = `Duplicate value for unique field: ${(exception.meta?.target as string[])?.join(', ') ?? 'unknown'}`;
      } else if (exception.code === 'P2025') {
        status = HttpStatus.NOT_FOUND;
        message = 'Record not found';
      } else if (exception.code === 'P2003') {
        status = HttpStatus.BAD_REQUEST;
        message = 'Operation violates a relation constraint';
      } else {
        status = HttpStatus.BAD_REQUEST;
        message = `Database error (${exception.code})`;
      }
    } else {
      this.logger.error(`Unhandled exception on ${request.method} ${request.url}`, (exception as Error)?.stack);
    }

    response.status(status).json({
      statusCode: status,
      message,
      path: request.url,
      timestamp: new Date().toISOString(),
    });
  }
}
