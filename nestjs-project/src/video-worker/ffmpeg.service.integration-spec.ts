import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import { createSampleVideo } from '../test/video-fixture';
import { FfmpegService, VideoProbeError } from './ffmpeg.service';

describe('FfmpegService (integration, real ffmpeg)', () => {
  const ffmpeg = new FfmpegService();
  let samplePath: string;

  beforeAll(async () => {
    samplePath = await createSampleVideo(2);
  }, 60000);

  it('should extract duration and stream metadata', async () => {
    const result = await ffmpeg.probe(samplePath);

    expect(result.durationSeconds).toBeCloseTo(2, 0);
    expect(result.width).toBe(320);
    expect(result.height).toBe(240);
    expect(result.videoCodec).toBe('h264');
    expect(result.audioCodec).toBe('aac');
    expect(result.frameRate).toBe(25);
  });

  it('should reject a file that is not a video', async () => {
    const textFile = join(tmpdir(), `${randomUUID()}.txt`);
    await writeFile(textFile, 'definitely not a video');

    await expect(ffmpeg.probe(textFile)).rejects.toThrow(VideoProbeError);
  });

  it('should extract a JPEG thumbnail frame', async () => {
    const jpeg = await ffmpeg.extractThumbnail(samplePath, 0.2);

    expect(jpeg[0]).toBe(0xff);
    expect(jpeg[1]).toBe(0xd8);
  });

  it('should probe a video read over a presigned storage URL', async () => {
    const storage = new StorageService(storageConfig());
    const key = `test/${randomUUID()}/sample.mp4`;
    await storage.putObject(key, await readFile(samplePath), 'video/mp4');

    try {
      const url = await storage.presignGetObject(key, { internal: true });
      const result = await ffmpeg.probe(url);
      expect(result.durationSeconds).toBeCloseTo(2, 0);
    } finally {
      await storage.deleteObject(key);
    }
  });
});
