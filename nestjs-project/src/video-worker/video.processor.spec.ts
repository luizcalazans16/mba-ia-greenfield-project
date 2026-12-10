import type { Job } from 'bullmq';
import { VideoProcessor } from './video.processor';

function job(attemptsMade: number, attempts = 3): Job<{ videoId: string }> {
  return {
    data: { videoId: 'video-1' },
    attemptsMade,
    opts: { attempts },
  } as Job<{ videoId: string }>;
}

describe('VideoProcessor', () => {
  let processing: { process: jest.Mock; markFailed: jest.Mock };
  let processor: VideoProcessor;

  beforeEach(() => {
    processing = {
      process: jest.fn().mockRejectedValue(new Error('probe failed')),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    processor = new VideoProcessor(processing as any);
  });

  it('should rethrow on a non-final attempt so BullMQ retries', async () => {
    await expect(processor.process(job(0))).rejects.toThrow('probe failed');
    expect(processing.markFailed).not.toHaveBeenCalled();
  });

  it('should mark the video failed and resolve on the final attempt', async () => {
    await expect(processor.process(job(2))).resolves.toBeUndefined();
    expect(processing.markFailed).toHaveBeenCalledWith(
      'video-1',
      'probe failed',
    );
  });

  it('should not mark failed when processing succeeds', async () => {
    processing.process.mockResolvedValue(undefined);

    await processor.process(job(0));

    expect(processing.markFailed).not.toHaveBeenCalled();
  });
});
