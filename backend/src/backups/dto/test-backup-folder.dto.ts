import { IsString, MaxLength, MinLength } from 'class-validator';

export class TestBackupFolderDto {
  @IsString()
  @MinLength(1)
  @MaxLength(400)
  path: string;
}
