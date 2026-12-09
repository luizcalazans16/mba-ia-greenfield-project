import { randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import { isUniqueViolation } from '../../common/database/pg-errors';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { generateVideoSlug } from '../video-slug.util';
import { VideoStatus } from '../video-status.enum';
import { Video } from './video.entity';

const TEN_GIB = 10737418240;

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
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
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: `video_${randomUUID()}@example.com`, password: 'x' });
    channel = await dataSource.getRepository(Channel).save({
      name: 'chan',
      nickname: `chan_${randomUUID().slice(0, 8)}`,
      user_id: user.id,
    });
  });

  function buildVideo(overrides: Partial<Video> = {}): Video {
    const id = randomUUID();
    return videoRepository.create({
      id,
      channel_id: channel.id,
      slug: generateVideoSlug(),
      title: 'My video',
      original_filename: 'clip.mp4',
      content_type: 'video/mp4',
      size_bytes: TEN_GIB,
      part_size_bytes: 67108864,
      part_count: 160,
      storage_key: `videos/${id}/original`,
      upload_id: 'upload-1',
      ...overrides,
    });
  }

  it('should default to draft and read size_bytes of 10 GiB back as a number', async () => {
    const saved = await videoRepository.save(buildVideo());

    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(typeof found.size_bytes).toBe('number');
    expect(found.size_bytes).toBe(TEN_GIB);
  });

  it('should read fractional duration_seconds back as a number', async () => {
    const saved = await videoRepository.save(
      buildVideo({ duration_seconds: 2.04 }),
    );

    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.duration_seconds).toBe(2.04);
  });

  it('should reject a duplicate slug with a unique violation on slug', async () => {
    const first = await videoRepository.save(buildVideo());

    const error = await videoRepository
      .insert(buildVideo({ slug: first.slug }))
      .catch((e: unknown) => e);

    expect(isUniqueViolation(error, 'slug')).toBe(true);
  });

  it('should delete videos when their channel is deleted', async () => {
    const saved = await videoRepository.save(buildVideo());

    await dataSource.query('DELETE FROM "channels" WHERE id = $1', [
      channel.id,
    ]);

    expect(await videoRepository.findOneBy({ id: saved.id })).toBeNull();
  });
});
