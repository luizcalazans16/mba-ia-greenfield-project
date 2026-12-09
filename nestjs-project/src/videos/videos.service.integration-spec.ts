import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { ChannelsService } from '../channels/channels.service';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video } from './entities/video.entity';
import { VideoStatus } from './video-status.enum';
import { VideosService } from './videos.service';

describe('VideosService (integration)', () => {
  let dataSource: DataSource;
  let storage: StorageService;
  let service: VideosService;
  let channelsService: ChannelsService;

  beforeAll(async () => {
    dataSource = createTestDataSource([
      User,
      Channel,
      RefreshToken,
      VerificationToken,
      Video,
    ]);
    await dataSource.initialize();
    channelsService = new ChannelsService(dataSource);
    storage = new StorageService(storageConfig());
    service = new VideosService(
      dataSource.getRepository(Video),
      channelsService,
      storage,
      { enqueue: jest.fn().mockResolvedValue(undefined) } as any,
      videoConfig(),
    );
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function createUserWithChannel(): Promise<{
    user: User;
    channel: Channel;
  }> {
    const user = await dataSource
      .getRepository(User)
      .save({ email: `up_${randomUUID()}@example.com`, password: 'x' });
    const channel = await channelsService.createChannel(user.id, user.email);
    return { user, channel };
  }

  it('should persist a draft video owned by the caller channel with an open multipart upload', async () => {
    const { user, channel } = await createUserWithChannel();

    const result = await service.initiateUpload(user.id, {
      title: 'Holiday',
      filename: 'holiday.mp4',
      size_bytes: 20 * 1024 * 1024,
      content_type: 'video/mp4',
    });

    const row = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: result.id });
    expect(row.status).toBe(VideoStatus.DRAFT);
    expect(row.channel_id).toBe(channel.id);
    expect(row.storage_key).toBe(`videos/${result.id}/original`);
    expect(row.upload_id).toBe(result.upload_id);
    expect(row.part_count).toBe(4);
    await storage.abortMultipartUpload(row.storage_key, result.upload_id);
  });
});
