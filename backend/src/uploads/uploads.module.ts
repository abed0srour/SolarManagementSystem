import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { MAX_UPLOAD_BYTES } from '../common/image-file';
import { UploadsController } from './uploads.controller';
import { UploadsService } from './uploads.service';

/**
 * Files are buffered in memory and handed to StorageService, rather than written
 * straight to a directory by multer: serverless has no writable working
 * directory. What a file is gets decided from its bytes (common/image-file).
 */
@Module({
  imports: [MulterModule.register({ storage: memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES } })],
  controllers: [UploadsController],
  providers: [UploadsService],
})
export class UploadsModule {}
