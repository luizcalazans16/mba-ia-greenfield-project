import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';
import { VideoStatus } from '../videos/video-status.enum';
import {
  MAX_PROCESSING_ERROR_LENGTH,
  videoStorageKeys,
} from '../videos/videos.constants';
import { FfmpegService } from './ffmpeg.service';

const THUMBNAIL_POSITION_RATIO = 0.1;

@Injectable()
export class VideoProcessingService {
  private readonly logger = new Logger(VideoProcessingService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    private readonly ffmpeg: FfmpegService,
  ) {}

  async process(videoId: string): Promise<void> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    // At-least-once delivery: stale or duplicate jobs are a no-op, not an error.
    if (!video || video.status !== VideoStatus.PROCESSING) {
      this.logger.warn(
        `Skipping video ${videoId}: ${video ? `status ${video.status}` : 'not found'}`,
      );
      return;
    }

    const input = await this.storage.presignGetObject(video.storage_key, {
      internal: true,
    });
    const probe = await this.ffmpeg.probe(input);
    const thumbnail = await this.ffmpeg.extractThumbnail(
      input,
      probe.durationSeconds * THUMBNAIL_POSITION_RATIO,
    );
    const thumbnailKey = videoStorageKeys.thumbnail(video.id);
    await this.storage.putObject(thumbnailKey, thumbnail, 'image/jpeg');

    await this.videoRepository.update(
      { id: video.id, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.READY,
        duration_seconds: Number(probe.durationSeconds.toFixed(3)),
        metadata: {
          width: probe.width,
          height: probe.height,
          video_codec: probe.videoCodec,
          audio_codec: probe.audioCodec,
          format_name: probe.formatName,
          bit_rate: probe.bitRate,
          frame_rate: probe.frameRate,
        },
        thumbnail_key: thumbnailKey,
        processed_at: new Date(),
      },
    );
  }

  async markFailed(videoId: string, message: string): Promise<void> {
    await this.videoRepository.update(
      { id: videoId, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.FAILED,
        processing_error: message.slice(0, MAX_PROCESSING_ERROR_LENGTH),
        processed_at: new Date(),
      },
    );
  }
}
