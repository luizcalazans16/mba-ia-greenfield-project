import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import { isUniqueViolation } from '../common/database/pg-errors';
import { VideoTooLargeException } from '../common/exceptions/domain.exception';
import videoConfig from '../config/video.config';
import { StorageService } from '../storage/storage.service';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { Video } from './entities/video.entity';
import { generateVideoSlug } from './video-slug.util';
import { VideoStatus } from './video-status.enum';
import { VIDEO_SLUG_MAX_ATTEMPTS, videoStorageKeys } from './videos.constants';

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
