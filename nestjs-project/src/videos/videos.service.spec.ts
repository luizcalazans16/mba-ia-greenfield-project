import { QueryFailedError } from 'typeorm';
import {
  InvalidUploadException,
  InvalidVideoStatusException,
  UploadExpiredException,
  VideoNotOwnedException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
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
  let videoRepository: {
    create: jest.Mock;
    insert: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };
  let producer: { enqueue: jest.Mock };
  let channelsService: { findByUserId: jest.Mock };
  let storage: {
    createMultipartUpload: jest.Mock;
    abortMultipartUpload: jest.Mock;
    presignUploadPart: jest.Mock;
    completeMultipartUpload: jest.Mock;
    headObject: jest.Mock;
    deleteObject: jest.Mock;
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
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    producer = { enqueue: jest.fn().mockResolvedValue(undefined) };
    channelsService = {
      findByUserId: jest.fn().mockResolvedValue({ id: 'channel-1' }),
    };
    storage = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-1'),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
      presignUploadPart: jest.fn((_k, _u, n) => Promise.resolve(`url-${n}`)),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      headObject: jest.fn().mockResolvedValue({ contentLength: 300 }),
      deleteObject: jest.fn().mockResolvedValue(undefined),
    };
    service = new VideosService(
      videoRepository as any,
      channelsService as any,
      storage as any,
      producer as any,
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

  function draftVideo(overrides: Record<string, unknown> = {}) {
    return {
      id: 'video-1',
      slug: 'abcdefghijk',
      status: VideoStatus.DRAFT,
      storage_key: 'videos/video-1/original',
      upload_id: 'upload-1',
      size_bytes: 300,
      part_count: 3,
      channel: { user_id: 'user-1' },
      ...overrides,
    };
  }

  const allParts = [1, 2, 3].map((n) => ({ partNumber: n, etag: `e${n}` }));

  describe('presignParts', () => {
    it('should reject a caller who does not own the video', async () => {
      videoRepository.findOne.mockResolvedValue(draftVideo());

      await expect(
        service.presignParts('intruder', 'video-1', [1]),
      ).rejects.toThrow(VideoNotOwnedException);
    });

    it('should reject a part number above part_count', async () => {
      videoRepository.findOne.mockResolvedValue(draftVideo());

      await expect(
        service.presignParts('user-1', 'video-1', [3, 4]),
      ).rejects.toThrow(InvalidUploadException);
      expect(storage.presignUploadPart).not.toHaveBeenCalled();
    });

    it('should return one presigned URL per requested part', async () => {
      videoRepository.findOne.mockResolvedValue(draftVideo());

      const result = await service.presignParts('user-1', 'video-1', [1, 3]);

      expect(result.parts).toEqual([
        { part_number: 1, url: 'url-1' },
        { part_number: 3, url: 'url-3' },
      ]);
    });
  });

  describe('completeUpload', () => {
    it('should reject a video that is no longer a draft', async () => {
      videoRepository.findOne.mockResolvedValue(
        draftVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(
        service.completeUpload('user-1', 'video-1', allParts),
      ).rejects.toThrow(InvalidVideoStatusException);
    });

    it('should reject a part list that does not cover 1..part_count without calling storage', async () => {
      videoRepository.findOne.mockResolvedValue(draftVideo());

      await expect(
        service.completeUpload('user-1', 'video-1', [allParts[0], allParts[2]]),
      ).rejects.toThrow(InvalidUploadException);
      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('should mark the video failed when the multipart upload expired', async () => {
      videoRepository.findOne.mockResolvedValue(draftVideo());
      storage.completeMultipartUpload.mockRejectedValue(
        new UploadExpiredException(),
      );

      await expect(
        service.completeUpload('user-1', 'video-1', allParts),
      ).rejects.toThrow(InvalidUploadException);
      expect(videoRepository.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.DRAFT },
        expect.objectContaining({
          status: VideoStatus.FAILED,
          processing_error: 'upload expired',
        }),
      );
      expect(producer.enqueue).not.toHaveBeenCalled();
    });

    it('should delete the object and mark failed when the stored size differs', async () => {
      videoRepository.findOne.mockResolvedValue(draftVideo());
      storage.headObject.mockResolvedValue({ contentLength: 299 });

      await expect(
        service.completeUpload('user-1', 'video-1', allParts),
      ).rejects.toThrow(InvalidUploadException);
      expect(storage.deleteObject).toHaveBeenCalledWith(
        'videos/video-1/original',
      );
      expect(videoRepository.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.DRAFT },
        expect.objectContaining({
          status: VideoStatus.FAILED,
          processing_error: 'size mismatch',
        }),
      );
    });

    it('should move the video to processing and then enqueue it', async () => {
      videoRepository.findOne.mockResolvedValue(draftVideo());

      const result = await service.completeUpload(
        'user-1',
        'video-1',
        allParts,
      );

      expect(videoRepository.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.DRAFT },
        { status: VideoStatus.PROCESSING, upload_id: null },
      );
      expect(producer.enqueue).toHaveBeenCalledWith('video-1');
      expect(videoRepository.update.mock.invocationCallOrder[0]).toBeLessThan(
        producer.enqueue.mock.invocationCallOrder[0],
      );
      expect(result).toEqual({
        id: 'video-1',
        slug: 'abcdefghijk',
        status: VideoStatus.PROCESSING,
      });
    });

    it('should not enqueue when a concurrent completion already moved the video', async () => {
      videoRepository.findOne.mockResolvedValue(draftVideo());
      videoRepository.update.mockResolvedValue({ affected: 0 });

      await expect(
        service.completeUpload('user-1', 'video-1', allParts),
      ).rejects.toThrow(InvalidVideoStatusException);
      expect(producer.enqueue).not.toHaveBeenCalled();
    });
  });
});
