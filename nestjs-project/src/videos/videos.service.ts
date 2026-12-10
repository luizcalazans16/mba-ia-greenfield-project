import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import { isUniqueViolation } from '../common/database/pg-errors';
import {
  InvalidUploadException,
  InvalidVideoStatusException,
  UploadExpiredException,
  VideoNotFoundException,
  VideoNotOwnedException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videoConfig from '../config/video.config';
import { StorageService } from '../storage/storage.service';
import type { UploadedPart } from '../storage/storage.service';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { Video } from './entities/video.entity';
import { VideoProcessingProducer } from './video-processing.producer';
import { generateVideoSlug } from './video-slug.util';
import { VideoStatus } from './video-status.enum';
import { VIDEO_SLUG_MAX_ATTEMPTS, videoStorageKeys } from './videos.constants';

export interface PresignedPart {
  part_number: number;
  url: string;
}

export interface CompleteUploadResult {
  id: string;
  slug: string;
  status: VideoStatus;
}

export interface VideoView {
  id: string;
  slug: string;
  title: string;
  status: VideoStatus;
  size_bytes: number;
  content_type: string;
  duration_seconds: number | null;
  metadata: Video['metadata'];
  processing_error: string | null;
  created_at: Date;
  processed_at: Date | null;
}

export interface InitiateUploadResult {
  id: string;
  slug: string;
  status: VideoStatus;
  upload_id: string;
  part_size_bytes: number;
  part_count: number;
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storage: StorageService,
    private readonly producer: VideoProcessingProducer,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiateUploadResult> {
    if (dto.size_bytes > this.config.maxSizeBytes) {
      throw new VideoTooLargeException(this.config.maxSizeBytes);
    }
    const channel = await this.channelsService.findByUserId(userId);
    const id = randomUUID();
    const storageKey = videoStorageKeys.original(id);
    const partSize = this.config.uploadPartSizeBytes;
    const uploadId = await this.storage.createMultipartUpload(
      storageKey,
      dto.content_type,
    );

    try {
      const video = await this.insertWithUniqueSlug({
        id,
        channel_id: channel.id,
        title: dto.title,
        original_filename: dto.filename,
        content_type: dto.content_type,
        size_bytes: dto.size_bytes,
        part_size_bytes: partSize,
        part_count: Math.ceil(dto.size_bytes / partSize),
        storage_key: storageKey,
        upload_id: uploadId,
        status: VideoStatus.DRAFT,
      });
      return {
        id: video.id,
        slug: video.slug,
        status: video.status,
        upload_id: uploadId,
        part_size_bytes: video.part_size_bytes,
        part_count: video.part_count,
      };
    } catch (err) {
      await this.storage.abortMultipartUpload(storageKey, uploadId);
      throw err;
    }
  }

  async findBySlug(slug: string): Promise<Video> {
    const video = await this.videoRepository.findOneBy({ slug });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  async getPublicView(slug: string): Promise<VideoView> {
    const v = await this.findBySlug(slug);
    return {
      id: v.id,
      slug: v.slug,
      title: v.title,
      status: v.status,
      size_bytes: v.size_bytes,
      content_type: v.content_type,
      duration_seconds: v.duration_seconds,
      metadata: v.metadata,
      processing_error: v.processing_error,
      created_at: v.created_at,
      processed_at: v.processed_at,
    };
  }

  async presignParts(
    userId: string,
    videoId: string,
    partNumbers: number[],
  ): Promise<{ parts: PresignedPart[] }> {
    const video = await this.findOwnedDraft(userId, videoId);
    const outOfRange = partNumbers.find((n) => n > video.part_count);
    if (outOfRange !== undefined) {
      throw new InvalidUploadException(
        `Part ${outOfRange} exceeds part_count ${video.part_count}`,
      );
    }
    const uploadId = video.upload_id as string;
    const parts = await Promise.all(
      [...new Set(partNumbers)].map(async (partNumber) => ({
        part_number: partNumber,
        url: await this.storage.presignUploadPart(
          video.storage_key,
          uploadId,
          partNumber,
        ),
      })),
    );
    return { parts };
  }

  async completeUpload(
    userId: string,
    videoId: string,
    parts: UploadedPart[],
  ): Promise<CompleteUploadResult> {
    const video = await this.findOwnedDraft(userId, videoId);
    this.assertCoversAllParts(parts, video.part_count);

    try {
      await this.storage.completeMultipartUpload(
        video.storage_key,
        video.upload_id as string,
        parts,
      );
    } catch (err) {
      if (err instanceof UploadExpiredException) {
        await this.failDraft(video.id, 'upload expired');
        throw new InvalidUploadException('Upload expired');
      }
      throw err;
    }

    const { contentLength } = await this.storage.headObject(video.storage_key);
    if (contentLength !== video.size_bytes) {
      await this.storage.deleteObject(video.storage_key);
      await this.failDraft(video.id, 'size mismatch');
      throw new InvalidUploadException(
        `Uploaded size ${contentLength} differs from declared ${video.size_bytes}`,
      );
    }

    const result = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.DRAFT },
      { status: VideoStatus.PROCESSING, upload_id: null },
    );
    if (!result.affected) {
      throw new InvalidVideoStatusException(VideoStatus.PROCESSING);
    }
    await this.producer.enqueue(video.id);
    return { id: video.id, slug: video.slug, status: VideoStatus.PROCESSING };
  }

  private async findOwnedDraft(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
      relations: { channel: true },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.channel.user_id !== userId) {
      throw new VideoNotOwnedException();
    }
    if (video.status !== VideoStatus.DRAFT) {
      throw new InvalidVideoStatusException(video.status);
    }
    return video;
  }

  private assertCoversAllParts(parts: UploadedPart[], partCount: number): void {
    const numbers = new Set(parts.map((p) => p.partNumber));
    const complete =
      parts.length === partCount &&
      numbers.size === partCount &&
      [...numbers].every((n) => n >= 1 && n <= partCount);
    if (!complete) {
      throw new InvalidUploadException(
        `Parts must cover exactly 1..${partCount}`,
      );
    }
  }

  private async failDraft(videoId: string, reason: string): Promise<void> {
    await this.videoRepository.update(
      { id: videoId, status: VideoStatus.DRAFT },
      { status: VideoStatus.FAILED, processing_error: reason, upload_id: null },
    );
  }

  private async insertWithUniqueSlug(data: Partial<Video>): Promise<Video> {
    for (let attempt = 1; ; attempt++) {
      const video = this.videoRepository.create({
        ...data,
        slug: generateVideoSlug(),
      });
      try {
        await this.videoRepository.insert(video);
        return video;
      } catch (err) {
        if (
          !isUniqueViolation(err, 'slug') ||
          attempt >= VIDEO_SLUG_MAX_ATTEMPTS
        ) {
          throw err;
        }
      }
    }
  }
}
