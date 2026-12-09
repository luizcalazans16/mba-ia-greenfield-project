import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PresignPartsDto } from './dto/presign-parts.dto';
import { VideosService } from './videos.service';
import type {
  CompleteUploadResult,
  InitiateUploadResult,
  PresignedPart,
  VideoView,
} from './videos.service';

const errorSchema = { $ref: getSchemaPath(ApiErrorEnvelope) };

// Players issue many Range requests and a 10 GiB upload many presign calls (TD-07).
@SkipThrottle()
@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      'Pre-registers the video as a draft and opens a multipart upload in object storage. The file itself is uploaded directly to storage using presigned part URLs.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft video created and multipart upload opened',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        slug: { type: 'string', example: 'dQw4w9WgXcQ' },
        status: { type: 'string', enum: ['draft'] },
        upload_id: { type: 'string' },
        part_size_bytes: { type: 'integer' },
        part_count: { type: 'integer' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid body',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid token',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'Channel not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 413,
    description: 'Video too large',
    schema: errorSchema,
  })
  initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResult> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/upload/parts')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Presign upload parts',
    description:
      'Returns presigned URLs to PUT each part directly to object storage. Call again for missing parts to resume an interrupted upload.',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned part URLs',
    schema: {
      properties: {
        parts: {
          type: 'array',
          items: {
            properties: {
              part_number: { type: 'integer' },
              url: { type: 'string', format: 'uri' },
            },
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid body or part number',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid token',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 403,
    description: 'Video belongs to another channel',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is no longer a draft',
    schema: errorSchema,
  })
  presignParts(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PresignPartsDto,
  ): Promise<{ parts: PresignedPart[] }> {
    return this.videosService.presignParts(user.sub, id, dto.part_numbers);
  }

  @Post(':id/upload/complete')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete an upload',
    description:
      'Completes the multipart upload, checks the stored size, moves the video to processing and queues it for metadata extraction and thumbnail generation.',
  })
  @ApiResponse({
    status: 200,
    description: 'Upload completed; video is processing',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        slug: { type: 'string' },
        status: { type: 'string', enum: ['processing'] },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Missing, invalid or expired parts, or size mismatch',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid token',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 403,
    description: 'Video belongs to another channel',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is no longer a draft',
    schema: errorSchema,
  })
  completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<CompleteUploadResult> {
    return this.videosService.completeUpload(
      user.sub,
      id,
      dto.parts.map((p) => ({ partNumber: p.part_number, etag: p.etag })),
    );
  }

  @Public()
  @Get(':slug')
  @ApiOperation({
    summary: 'Get a video by slug',
    description:
      'Returns the video metadata and processing status. Reachable by anyone with the slug (no listing in this phase).',
  })
  @ApiResponse({
    status: 200,
    description: 'Video found',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        slug: { type: 'string' },
        title: { type: 'string' },
        status: {
          type: 'string',
          enum: ['draft', 'processing', 'ready', 'failed'],
        },
        size_bytes: { type: 'integer' },
        content_type: { type: 'string' },
        duration_seconds: { type: 'number', nullable: true },
        metadata: { type: 'object', nullable: true },
        processing_error: { type: 'string', nullable: true },
        created_at: { type: 'string', format: 'date-time' },
        processed_at: { type: 'string', format: 'date-time', nullable: true },
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  findBySlug(@Param('slug') slug: string): Promise<VideoView> {
    return this.videosService.getPublicView(slug);
  }
}
