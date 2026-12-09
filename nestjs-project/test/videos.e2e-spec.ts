import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createSampleVideo } from '../src/test/video-fixture';
import * as argon2 from 'argon2';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { AppModule } from '../src/app.module';
import { ChannelsService } from '../src/channels/channels.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { VIDEO_PROCESSING_QUEUE } from '../src/queue/queue.constants';
import { User } from '../src/users/entities/user.entity';
import { Video } from '../src/videos/entities/video.entity';

const TEN_GIB = 10737418240;
const TEST_PART_SIZE = 5242880;

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let throttlerStorage: ThrottlerStorageService;
  let queue: Queue;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    queue = moduleFixture.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  async function loginNewUser(): Promise<string> {
    const email = `videos_${randomUUID()}@example.com`;
    const password = 'password123';
    const user = await dataSource.getRepository(User).save({
      email,
      password: await argon2.hash(password),
      is_confirmed: true,
    });
    await app.get(ChannelsService).createChannel(user.id, email);
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    return res.body.access_token as string;
  }

  function initiate(token: string, overrides: Record<string, unknown> = {}) {
    return request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'My trip',
        filename: 'trip.mp4',
        size_bytes: 1024,
        content_type: 'video/mp4',
        ...overrides,
      });
  }

  describe('POST /videos', () => {
    it('should reject an anonymous request with 401', async () => {
      await request(app.getHttpServer())
        .post('/videos')
        .send({
          title: 't',
          filename: 'f.mp4',
          size_bytes: 1,
          content_type: 'video/mp4',
        })
        .expect(401);
    });

    it('should create a draft video and return the upload plan', async () => {
      const token = await loginNewUser();

      const res = await initiate(token).expect(201);

      expect(res.body).toEqual({
        id: expect.any(String),
        slug: expect.stringMatching(/^[A-Za-z0-9_-]{11}$/),
        status: 'draft',
        upload_id: expect.any(String),
        part_size_bytes: TEST_PART_SIZE,
        part_count: 1,
      });
    });

    it('should accept exactly 10 GiB and plan the parts', async () => {
      const token = await loginNewUser();

      const res = await initiate(token, { size_bytes: TEN_GIB }).expect(201);

      expect(res.body.part_count).toBe(Math.ceil(TEN_GIB / TEST_PART_SIZE));
    });

    it('should reject one byte above 10 GiB with 400', async () => {
      const token = await loginNewUser();

      const res = await initiate(token, { size_bytes: TEN_GIB + 1 }).expect(
        400,
      );

      expect(res.body.error).toBe('VALIDATION_ERROR');
    });

    it('should reject a non-video content type with 400', async () => {
      const token = await loginNewUser();

      await initiate(token, { content_type: 'application/pdf' }).expect(400);
    });
  });

  function presign(token: string, id: string, partNumbers: number[]) {
    return request(app.getHttpServer())
      .post(`/videos/${id}/upload/parts`)
      .set('Authorization', `Bearer ${token}`)
      .send({ part_numbers: partNumbers });
  }

  function complete(
    token: string,
    id: string,
    parts: { part_number: number; etag: string }[],
  ) {
    return request(app.getHttpServer())
      .post(`/videos/${id}/upload/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts });
  }

  async function putParts(
    token: string,
    id: string,
    chunks: Buffer[],
  ): Promise<{ part_number: number; etag: string }[]> {
    const res = await presign(
      token,
      id,
      chunks.map((_, i) => i + 1),
    ).expect(200);
    const urls = res.body.parts as { part_number: number; url: string }[];
    return Promise.all(
      urls.map(async ({ part_number, url }) => {
        const put = await fetch(url, {
          method: 'PUT',
          body: new Uint8Array(chunks[part_number - 1]),
        });
        expect(put.status).toBe(200);
        return { part_number, etag: put.headers.get('etag')! };
      }),
    );
  }

  describe('POST /videos/:id/upload/parts', () => {
    it('should reject a caller who does not own the video with 403', async () => {
      const owner = await loginNewUser();
      const intruder = await loginNewUser();
      const { body } = await initiate(owner).expect(201);

      const res = await presign(intruder, body.id, [1]).expect(403);

      expect(res.body.error).toBe('VIDEO_NOT_OWNED');
    });

    it('should reject part number 0 with 400', async () => {
      const token = await loginNewUser();
      const { body } = await initiate(token).expect(201);

      await presign(token, body.id, [0]).expect(400);
    });

    it('should presign the last part of a 10 GiB draft and reject the one after it', async () => {
      const token = await loginNewUser();
      const { body } = await initiate(token, { size_bytes: TEN_GIB }).expect(
        201,
      );

      const ok = await presign(token, body.id, [body.part_count]).expect(200);
      const ko = await presign(token, body.id, [body.part_count + 1]).expect(
        400,
      );

      expect(ok.body.parts[0].url).toContain(`partNumber=${body.part_count}`);
      expect(ko.body.error).toBe('INVALID_UPLOAD');
    });
  });

  describe('POST /videos/:id/upload/complete', () => {
    it('should complete a two-part upload sent straight to storage and queue processing', async () => {
      const token = await loginNewUser();
      const chunks = [randomBytes(TEST_PART_SIZE), randomBytes(10)];
      const { body } = await initiate(token, {
        size_bytes: TEST_PART_SIZE + 10,
      }).expect(201);
      expect(body.part_count).toBe(2);
      const parts = await putParts(token, body.id, chunks);

      const res = await complete(token, body.id, parts).expect(200);

      expect(res.body).toEqual({
        id: body.id,
        slug: body.slug,
        status: 'processing',
      });
      const row = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: body.id });
      expect(row.upload_id).toBeNull();
      // The running video-worker may already have consumed (and removed) the job.
      const job = await queue.getJob(body.id);
      if (job) expect(job.data).toEqual({ videoId: body.id });
    });

    it('should reject a second completion with 409', async () => {
      const token = await loginNewUser();
      const { body } = await initiate(token, { size_bytes: 10 }).expect(201);
      const parts = await putParts(token, body.id, [randomBytes(10)]);
      await complete(token, body.id, parts).expect(200);

      const res = await complete(token, body.id, parts).expect(409);

      expect(res.body.error).toBe('INVALID_VIDEO_STATUS');
    });

    it('should reject completion when the uploaded size differs from the declared size', async () => {
      const token = await loginNewUser();
      const { body } = await initiate(token, { size_bytes: 20 }).expect(201);
      const parts = await putParts(token, body.id, [randomBytes(10)]);

      const res = await complete(token, body.id, parts).expect(400);

      expect(res.body.error).toBe('INVALID_UPLOAD');
      const row = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: body.id });
      expect(row.status).toBe('failed');
    });
  });

  async function waitForStatus(
    slug: string,
    statuses: string[],
    timeoutMs: number,
  ): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}`)
        .expect(200);
      if (statuses.includes(res.body.status)) return res.body;
      if (Date.now() > deadline) {
        throw new Error(`video ${slug} stuck in ${res.body.status}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  async function uploadFile(token: string, file: Buffer) {
    const { body } = await initiate(token, { size_bytes: file.length }).expect(
      201,
    );
    const chunks: Buffer[] = [];
    for (let i = 0; i < file.length; i += TEST_PART_SIZE) {
      chunks.push(file.subarray(i, i + TEST_PART_SIZE));
    }
    const parts = await putParts(token, body.id, chunks);
    await complete(token, body.id, parts).expect(200);
    return body as { id: string; slug: string };
  }

  describe('processing pipeline (requires the video-worker container)', () => {
    it('should process an uploaded video to ready with duration and metadata', async () => {
      const token = await loginNewUser();
      const sample = await readFile(await createSampleVideo(2));

      const { slug } = await uploadFile(token, sample);
      const video = await waitForStatus(slug, ['ready', 'failed'], 60000);

      expect(video.status).toBe('ready');
      expect(video.duration_seconds).toBeCloseTo(2, 0);
      expect(video.metadata).toMatchObject({ width: 320, height: 240 });
    }, 90000);

    it('should mark a non-video upload as failed after the retries', async () => {
      const token = await loginNewUser();

      const { slug } = await uploadFile(
        token,
        randomBytes(TEST_PART_SIZE + 1024),
      );
      const video = await waitForStatus(slug, ['ready', 'failed'], 90000);

      expect(video.status).toBe('failed');
      expect(video.processing_error).toEqual(expect.any(String));
    }, 120000);
  });

  describe('playback by slug', () => {
    let token: string;
    let sample: Buffer;
    let slug: string;

    beforeEach(async () => {
      token = await loginNewUser();
      sample ??= await readFile(await createSampleVideo(2));
      ({ slug } = await uploadFile(token, sample));
      await waitForStatus(slug, ['ready'], 60000);
    }, 90000);

    it('should stream a byte range with 206 Partial Content', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}/stream`)
        .set('Range', 'bytes=0-99')
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(206);

      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['content-range']).toBe(`bytes 0-99/${sample.length}`);
      expect((res.body as Buffer).equals(sample.subarray(0, 100))).toBe(true);
    });

    it('should stream the whole file with 200 without a Range header', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}/stream`)
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(res.headers['content-length']).toBe(String(sample.length));
      expect((res.body as Buffer).equals(sample)).toBe(true);
    });

    it('should answer 416 for a range past the end', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}/stream`)
        .set('Range', `bytes=${sample.length}-`)
        .expect(416);

      expect(res.body.error).toBe('RANGE_NOT_SATISFIABLE');
    });

    it('should not throttle a player issuing many range requests', async () => {
      for (let i = 0; i < 15; i++) {
        await request(app.getHttpServer())
          .get(`/videos/${slug}/stream`)
          .set('Range', `bytes=${i * 10}-${i * 10 + 9}`)
          .expect(206);
      }
    });

    it('should redirect download to an attachment URL serving the original bytes', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}/download`)
        .expect(302);

      const file = await fetch(res.headers.location);
      expect(file.status).toBe(200);
      expect(file.headers.get('content-disposition')).toContain('attachment');
      expect(Buffer.from(await file.arrayBuffer()).equals(sample)).toBe(true);
    });

    it('should redirect thumbnail to a JPEG', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}/thumbnail`)
        .expect(302);

      const image = await fetch(res.headers.location);
      expect(image.headers.get('content-type')).toBe('image/jpeg');
    });
  });

  describe('playback guards', () => {
    it('should answer 409 when streaming a video that is not ready', async () => {
      const token = await loginNewUser();
      const { body } = await initiate(token).expect(201);

      const res = await request(app.getHttpServer())
        .get(`/videos/${body.slug}/stream`)
        .expect(409);

      expect(res.body.error).toBe('VIDEO_NOT_READY');
    });

    it('should answer 404 for an unknown slug', async () => {
      const res = await request(app.getHttpServer())
        .get('/videos/unknownslug/stream')
        .expect(404);

      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('should give every video its own slug', async () => {
      const token = await loginNewUser();

      const a = await initiate(token).expect(201);
      const b = await initiate(token).expect(201);

      expect(a.body.slug).not.toBe(b.body.slug);
    });
  });
});
