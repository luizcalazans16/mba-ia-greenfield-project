import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsString,
  Length,
  Min,
  ValidateNested,
} from 'class-validator';

export class UploadedPartDto {
  /** 1-based part number. */
  @IsInt()
  @Min(1)
  part_number: number;

  /** ETag header returned by storage for the part PUT. */
  @IsString()
  @Length(1, 256)
  etag: string;
}

export class CompleteUploadDto {
  /** Every part of the upload, 1..part_count. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10000)
  @ValidateNested({ each: true })
  @Type(() => UploadedPartDto)
  parts: UploadedPartDto[];
}
