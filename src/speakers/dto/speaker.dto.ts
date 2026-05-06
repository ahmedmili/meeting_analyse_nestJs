import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class CreateSpeakerDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4096)
  @Type(() => Number)
  @IsNumber({}, { each: true })
  embedding!: number[];

  @IsOptional()
  @IsString()
  @IsUUID()
  profile_id?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  meeting_id?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  speaker_id?: string;
}

export class EnrollFromMeetingDto {
  @IsString()
  @IsNotEmpty()
  meetingId!: string;

  @IsString()
  @IsNotEmpty()
  speakerId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @IsUUID()
  profile_id?: string;
}

export class UpdateSpeakerDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;
}
