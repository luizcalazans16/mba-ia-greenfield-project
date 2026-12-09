import { Injectable } from '@nestjs/common';
import type { Readable } from 'node:stream';
import {
  RangeNotSatisfiableException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { buildAttachmentDisposition } from './content-disposition.util';
import type { Video } from './entities/video.entity';
import { parseRangeHeader } from './range.util';
import { VideoStatus } from './video-status.enum';
import { VideosService } from './videos.service';

export interface VideoStream {
  status: 200 | 206;
  headers: Record<string, string>;
  stream: Readable;
}

@Injectable()
export class VideoPlaybackService {
  constructor(
    private readonly videosService: VideosService,
    private readonly storage: StorageService,
  ) {}

  async openStream(slug: string, rangeHeader?: string): Promise<VideoStream> {
    const video = await this.findReady(slug);
    const size = video.size_bytes;
    const range = parseRangeHeader(rangeHeader, size);
    if (range === 'unsatisfiable') {
      throw new RangeNotSatisfiableException();
    }

    const headers: Record<string, string> = {
      'Accept-Ranges': 'bytes',
      'Content-Type': video.content_type,
    };
    if (!range) {
      headers['Content-Length'] = String(size);
      return {
        status: 200,
        headers,
        stream: await this.storage.getObjectStream(video.storage_key),
      };
    }

    headers['Content-Length'] = String(range.end - range.start + 1);
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    return {
      status: 206,
      headers,
      stream: await this.storage.getObjectStream(video.storage_key, range),
    };
  }

  async getDownloadUrl(slug: string): Promise<string> {
    const video = await this.findReady(slug);
    return this.storage.presignGetObject(video.storage_key, {
      contentDisposition: buildAttachmentDisposition(video.original_filename),
    });
  }

  async getThumbnailUrl(slug: string): Promise<string> {
    const video = await this.findReady(slug);
    return this.storage.presignGetObject(video.thumbnail_key as string);
  }

  private async findReady(slug: string): Promise<Video> {
    const video = await this.videosService.findBySlug(slug);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }
}
