import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import {
  InvalidUploadException,
  UploadExpiredException,
} from '../common/exceptions/domain.exception';
import { StorageService } from './storage.service';

const FIVE_MIB = 5 * 1024 * 1024;

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function putPart(url: string, body: Buffer): Promise<string> {
  const res = await fetch(url, { method: 'PUT', body: new Uint8Array(body) });
  expect(res.status).toBe(200);
  const etag = res.headers.get('etag');
  expect(etag).toBeTruthy();
  return etag!;
}

describe('StorageService (integration, MinIO)', () => {
  let storage: StorageService;
  const prefix = `test/${randomUUID()}`;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
      ],
      providers: [StorageService],
    }).compile();
    storage = moduleRef.get(StorageService);
  });

  afterAll(async () => {
    for (const key of createdKeys) await storage.deleteObject(key);
  });

  async function uploadInTwoParts(key: string): Promise<Buffer> {
    const part1 = randomBytes(FIVE_MIB);
    const part2 = randomBytes(10);
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    const etag1 = await putPart(
      await storage.presignUploadPart(key, uploadId, 1),
      part1,
    );
    const etag2 = await putPart(
      await storage.presignUploadPart(key, uploadId, 2),
      part2,
    );
    await storage.completeMultipartUpload(key, uploadId, [
      { partNumber: 2, etag: etag2 },
      { partNumber: 1, etag: etag1 },
    ]);
    createdKeys.push(key);
    return Buffer.concat([part1, part2]);
  }

  it('completes a multipart upload whose parts were PUT directly to storage', async () => {
    const key = `${prefix}/roundtrip`;

    await uploadInTwoParts(key);

    const head = await storage.headObject(key);
    expect(head.contentLength).toBe(FIVE_MIB + 10);
    expect(head.contentType).toBe('video/mp4');
  });

  it('returns exactly the requested bytes for a ranged read', async () => {
    const key = `${prefix}/ranged`;
    const original = await uploadInTwoParts(key);

    const bytes = await readAll(
      await storage.getObjectStream(key, { start: 100, end: 109 }),
    );

    expect(bytes.equals(original.subarray(100, 110))).toBe(true);
  });

  it('throws InvalidUploadException when an ETag does not match', async () => {
    const key = `${prefix}/bad-etag`;
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    await putPart(
      await storage.presignUploadPart(key, uploadId, 1),
      randomBytes(10),
    );

    await expect(
      storage.completeMultipartUpload(key, uploadId, [
        { partNumber: 1, etag: '"00000000000000000000000000000000"' },
      ]),
    ).rejects.toThrow(InvalidUploadException);
    await storage.abortMultipartUpload(key, uploadId);
  });

  it('throws UploadExpiredException for an unknown upload id', async () => {
    await expect(
      storage.completeMultipartUpload(`${prefix}/missing`, 'no-such-upload', [
        { partNumber: 1, etag: '"x"' },
      ]),
    ).rejects.toThrow(UploadExpiredException);
  });

  it('stores an object and signs a download URL with attachment disposition', async () => {
    const key = `${prefix}/thumb.jpg`;
    await storage.putObject(key, Buffer.from('jpeg-bytes'), 'image/jpeg');
    createdKeys.push(key);

    const url = await storage.presignGetObject(key, {
      contentDisposition: 'attachment; filename="a.mp4"',
    });
    const res = await fetch(url);

    expect(url).toContain('response-content-disposition=');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="a.mp4"',
    );
  });
});
