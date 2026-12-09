import { QueryFailedError } from 'typeorm';
import { VideoTooLargeException } from '../common/exceptions/domain.exception';
import type { InitiateUploadDto } from './dto/initiate-upload.dto';
import { VideoStatus } from './video-status.enum';
import { VideosService } from './videos.service';

const TEN_GIB = 10737418240;
const SIXTY_FOUR_MIB = 67108864;

function uniqueSlugError(): QueryFailedError {
  const err = new QueryFailedError('INSERT', [], new Error('dup')) as any;
  err.code = '23505';
  err.detail = 'Key (slug)=(abc) already exists.';
  return err;
}

describe('VideosService', () => {
  let videoRepository: { create: jest.Mock; insert: jest.Mock };
  let channelsService: { findByUserId: jest.Mock };
  let storage: {
    createMultipartUpload: jest.Mock;
    abortMultipartUpload: jest.Mock;
  };
  let service: VideosService;

  const dto: InitiateUploadDto = {
    title: 'Trip',
    filename: 'trip.mp4',
    size_bytes: TEN_GIB,
    content_type: 'video/mp4',
  };

  beforeEach(() => {
    videoRepository = {
      create: jest.fn((data) => ({ ...data })),
      insert: jest.fn().mockResolvedValue(undefined),
    };
    channelsService = {
      findByUserId: jest.fn().mockResolvedValue({ id: 'channel-1' }),
    };
    storage = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-1'),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
    };
    service = new VideosService(
      videoRepository as any,
      channelsService as any,
      storage as any,
      {
        maxSizeBytes: TEN_GIB,
        uploadPartSizeBytes: SIXTY_FOUR_MIB,
        processingAttempts: 3,
        processingBackoffMs: 5000,
      },
    );
  });

  describe('initiateUpload', () => {
    it('should plan 160 parts for 10 GiB with 64 MiB parts', async () => {
      const result = await service.initiateUpload('user-1', dto);

      expect(result.part_count).toBe(160);
      expect(result.part_size_bytes).toBe(SIXTY_FOUR_MIB);
      expect(result.status).toBe(VideoStatus.DRAFT);
      expect(result.upload_id).toBe('upload-1');
    });

    it('should plan a single part for a small file', async () => {
      const result = await service.initiateUpload('user-1', {
        ...dto,
        size_bytes: 100,
      });

      expect(result.part_count).toBe(1);
    });

    it('should open the multipart upload under videos/{id}/original', async () => {
      const result = await service.initiateUpload('user-1', dto);

      expect(storage.createMultipartUpload).toHaveBeenCalledWith(
        `videos/${result.id}/original`,
        'video/mp4',
      );
    });

    it('should reject sizes above the configured limit before touching storage', async () => {
      await expect(
        service.initiateUpload('user-1', { ...dto, size_bytes: TEN_GIB + 1 }),
      ).rejects.toThrow(VideoTooLargeException);
      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('should retry with a new slug on a slug collision', async () => {
      videoRepository.insert
        .mockRejectedValueOnce(uniqueSlugError())
        .mockResolvedValueOnce(undefined);

      const result = await service.initiateUpload('user-1', dto);

      const slugs = videoRepository.create.mock.results.map(
        (r) => (r.value as { slug: string }).slug,
      );
      expect(videoRepository.insert).toHaveBeenCalledTimes(2);
      expect(result.slug).toBe(slugs[1]);
    });

    it('should abort the multipart upload and rethrow when the insert fails', async () => {
      const failure = new Error('db down');
      videoRepository.insert.mockRejectedValueOnce(failure);

      await expect(service.initiateUpload('user-1', dto)).rejects.toBe(failure);
      expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
        expect.stringMatching(/^videos\/.+\/original$/),
        'upload-1',
      );
    });
  });
});
