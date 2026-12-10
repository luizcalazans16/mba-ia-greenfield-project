import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { createSampleVideo } from '../test/video-fixture';
import { User } from '../users/entities/user.entity';
import { Video } from '../videos/entities/video.entity';
import { generateVideoSlug } from '../videos/video-slug.util';
import { VideoStatus } from '../videos/video-status.enum';
import { videoStorageKeys } from '../videos/videos.constants';
import { FfmpegService, VideoProbeError } from './ffmpeg.service';
import { VideoProcessingService } from './video-processing.service';

describe('VideoProcessingService (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storage: StorageService;
  let service: VideoProcessingService;
  let sample: Buffer;
  let channel: Channel;

  beforeAll(async () => {
    dataSource = createTestDataSource([
      User,
      Channel,
      RefreshToken,
      VerificationToken,
      Video,
    ]);
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
    storage = new StorageService(storageConfig());
    service = new VideoProcessingService(
      videoRepository,
      storage,
      new FfmpegService(),
    );
    sample = await readFile(await createSampleVideo(2));
  }, 60000);

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: `proc_${randomUUID()}@example.com`, password: 'x' });
    channel = await dataSource.getRepository(Channel).save({
      name: 'proc',
      nickname: `proc_${randomUUID().slice(0, 8)}`,
      user_id: user.id,
    });
  });

  async function storedVideo(
    body: Buffer,
    status = VideoStatus.PROCESSING,
  ): Promise<Video> {
    const id = randomUUID();
    const key = videoStorageKeys.original(id);
    await storage.putObject(key, body, 'video/mp4');
    return videoRepository.save({
      id,
      channel_id: channel.id,
      slug: generateVideoSlug(),
      title: 'Sample',
      status,
      original_filename: 'sample.mp4',
      content_type: 'video/mp4',
      size_bytes: body.length,
      part_size_bytes: 5242880,
      part_count: 1,
      storage_key: key,
      upload_id: null,
    });
  }

  it('should move a processing video to ready with metadata and a thumbnail', async () => {
    const video = await storedVideo(sample);

    await service.process(video.id);

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.status).toBe(VideoStatus.READY);
    expect(row.duration_seconds).toBeCloseTo(2, 0);
    expect(row.metadata).toMatchObject({
      width: 320,
      height: 240,
      video_codec: 'h264',
    });
    expect(row.thumbnail_key).toBe(videoStorageKeys.thumbnail(video.id));
    expect(row.processed_at).toBeInstanceOf(Date);
    const thumb = await storage.headObject(row.thumbnail_key!);
    expect(thumb.contentType).toBe('image/jpeg');
  });

  it('should resolve without changes for an unknown video id', async () => {
    await expect(service.process(randomUUID())).resolves.toBeUndefined();
  });

  it('should leave a video that is not processing untouched', async () => {
    const video = await storedVideo(sample, VideoStatus.READY);

    await service.process(video.id);

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.status).toBe(VideoStatus.READY);
    expect(row.thumbnail_key).toBeNull();
  });

  it('should throw VideoProbeError for bytes that are not a video', async () => {
    const video = await storedVideo(randomBytes(4096));

    await expect(service.process(video.id)).rejects.toThrow(VideoProbeError);
  });

  it('should record a truncated error when marked failed', async () => {
    const video = await storedVideo(sample);

    await service.markFailed(video.id, 'x'.repeat(1500));

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.status).toBe(VideoStatus.FAILED);
    expect(row.processing_error).toHaveLength(1000);
  });
});
