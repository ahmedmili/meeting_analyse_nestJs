import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class MeetingChatHistoryItemDto {
  @IsIn(['user', 'assistant'])
  role!: 'user' | 'assistant';

  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  content!: string;
}

export class CreateMeetingDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  meeting_date?: string;

  @IsOptional()
  @IsString()
  user_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  category_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  summary_model?: string;

  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsString()
  @IsIn(['fr', 'en', 'ar', 'auto'])
  lang?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  actual_format?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  format?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  client_meeting_id?: string;

  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(8)
  expected_speakers?: number;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  capture_preset?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  capture_engine?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  capture_sample_rate?: string;
}

export class MeetingChatDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(8000)
  message!: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MeetingChatHistoryItemDto)
  history?: MeetingChatHistoryItemDto[];
}
