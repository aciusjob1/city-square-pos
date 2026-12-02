import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { mkdirSync } from 'node:fs';
import { BackupsService, backupStorageDir } from './backups.service';
import { CreateBackupDto } from './dto/create-backup.dto';
import { PatchBackupSettingsDto } from './dto/patch-backup-settings.dto';
import { TestBackupFolderDto } from './dto/test-backup-folder.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const multer = require('multer');

const uploadStorage = multer.diskStorage({
  destination: (_req: unknown, _file: unknown, cb: (error: Error | null, dir: string) => void) => {
    const dir = backupStorageDir();
    mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (
    _req: unknown,
    file: { originalname?: string },
    cb: (error: Error | null, name: string) => void,
  ) => {
    const ok = /\.dump$/i.test(file.originalname || '');
    cb(null, 'upload-' + Date.now() + '-' + Math.round(Math.random() * 1e6) + (ok ? '.dump' : '.bin'));
  },
});

@Controller('backups')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('MANAGER', 'ADMIN')
export class BackupsController {
  constructor(private readonly backups: BackupsService) {}

  @Get()
  overview(@Query('q') q?: string) {
    return this.backups.overview(q);
  }

  @Post()
  create(@Body() dto: CreateBackupDto) {
    return this.backups.create(dto.cloud === true);
  }

  @Patch('settings')
  @Roles('ADMIN')
  patchSettings(@Body() dto: PatchBackupSettingsDto) {
    return this.backups.patchSettings(dto);
  }

  @Get('folders')
  @Roles('ADMIN')
  folders() {
    return this.backups.folders();
  }

  @Post('folders/test')
  @Roles('ADMIN')
  testFolder(@Body() dto: TestBackupFolderDto) {
    return this.backups.testFolder(dto.path);
  }

  @Get('search')
  @Roles('ADMIN')
  search(@Query('q') q?: string) {
    return this.backups.search(q || '');
  }

  @Post('upload')
  @Roles('ADMIN')
  @UseInterceptors(
    FileInterceptor('file', { storage: uploadStorage, limits: { fileSize: 2 * 1024 * 1024 * 1024 } }),
  )
  upload(@UploadedFile() file: any) {
    return this.backups.importUpload(file);
  }

  @Post(':location/:name/restore')
  @Roles('ADMIN')
  restore(@Param('location') location: string, @Param('name') name: string) {
    return this.backups.restore(location, name);
  }

  @Delete(':location/:name')
  @Roles('ADMIN')
  remove(@Param('location') location: string, @Param('name') name: string) {
    return this.backups.delete(location, name);
  }
}
