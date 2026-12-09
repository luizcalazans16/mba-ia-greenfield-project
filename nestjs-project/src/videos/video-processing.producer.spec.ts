import { VideoProcessingProducer } from './video-processing.producer';

describe('VideoProcessingProducer', () => {
  it('should enqueue a process-video job keyed by the video id with retry options', async () => {
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    const producer = new VideoProcessingProducer(queue as any, {
      maxSizeBytes: 10737418240,
      uploadPartSizeBytes: 67108864,
      processingAttempts: 3,
      processingBackoffMs: 5000,
    });

    await producer.enqueue('video-1');

    expect(queue.add).toHaveBeenCalledWith(
      'process-video',
      { videoId: 'video-1' },
      {
        jobId: 'video-1',
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: 100,
      },
    );
  });
});
