import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

export class PatchBackupSettingsDto {
  @IsOptional()
  @IsBoolean()
  autoEnabled?: boolean;

  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'autoTime must be HH:MM' })
  autoTime?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  retention?: number;

  @IsOptional()
  @IsBoolean()
  cloudEnabled?: boolean;

  @IsOptional()
  @ValidateIf((o: PatchBackupSettingsDto) => o.cloudPath !== null)
  @IsString()
  @MaxLength(400)
  cloudPath?: string | null;
}
