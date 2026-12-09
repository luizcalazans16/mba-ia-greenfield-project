import { IsIn, IsInt, IsString, Length, Max, Min } from 'class-validator';
import {
  ALLOWED_VIDEO_CONTENT_TYPES,
  MAX_VIDEO_SIZE_BYTES,
} from '../videos.constants';

export class InitiateUploadDto {
  /** Video title shown to viewers. */
  @IsString()
  @Length(1, 100)
  title: string;

  /** Original file name, used as the download file name. */
  @IsString()
  @Length(1, 255)
  filename: string;

  /** Exact file size in bytes (at most 10 GiB = 10737418240). */
  @IsInt()
  @Min(1)
  @Max(MAX_VIDEO_SIZE_BYTES)
  size_bytes: number;

  /** MIME type of the file. */
  @IsIn(ALLOWED_VIDEO_CONTENT_TYPES)
  content_type: string;
}
