import { Readable } from 'node:stream';
import {
  RangeNotSatisfiableException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import { VideoPlaybackService } from './video-playback.service';
import { VideoStatus } from './video-status.enum';

describe('VideoPlaybackService', () => {
  let videosService: { findBySlug: jest.Mock };
  let storage: { getObjectStream: jest.Mock; presignGetObject: jest.Mock };
  let service: VideoPlaybackService;

  const readyVideo = {
    status: VideoStatus.READY,
    size_bytes: 1000,
    content_type: 'video/mp4',
    storage_key: 'videos/v/original',
    thumbnail_key: 'videos/v/thumbnail.jpg',
    original_filename: 'clip.mp4',
  };

  beforeEach(() => {
    videosService = { findBySlug: jest.fn().mockResolvedValue(readyVideo) };
    storage = {
      getObjectStream: jest.fn().mockResolvedValue(Readable.from([])),
      presignGetObject: jest.fn().mockResolvedValue('signed-url'),
    };
    service = new VideoPlaybackService(videosService as any, storage as any);
  });

  it('should refuse a video that is not ready', async () => {
    videosService.findBySlug.mockResolvedValue({
      ...readyVideo,
      status: VideoStatus.PROCESSING,
    });

    await expect(service.openStream('slug')).rejects.toThrow(
      VideoNotReadyException,
    );
  });

  it('should answer 206 with partial-content headers for a range', async () => {
    const result = await service.openStream('slug', 'bytes=0-99');

    expect(result.status).toBe(206);
    expect(result.headers).toMatchObject({
      'Accept-Ranges': 'bytes',
      'Content-Range': 'bytes 0-99/1000',
      'Content-Length': '100',
    });
    expect(storage.getObjectStream).toHaveBeenCalledWith('videos/v/original', {
      start: 0,
      end: 99,
    });
  });

  it('should answer 200 with the full length without a range', async () => {
    const result = await service.openStream('slug');

    expect(result.status).toBe(200);
    expect(result.headers['Content-Length']).toBe('1000');
  });

  it('should reject an unsatisfiable range', async () => {
    await expect(service.openStream('slug', 'bytes=1000-')).rejects.toThrow(
      RangeNotSatisfiableException,
    );
  });

  it('should sign the download URL as an attachment with the original name', async () => {
    await service.getDownloadUrl('slug');

    expect(storage.presignGetObject).toHaveBeenCalledWith('videos/v/original', {
      contentDisposition: expect.stringContaining('filename="clip.mp4"'),
    });
  });
});
