import { randomUUID } from 'node:crypto';
import * as argon2 from 'argon2';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { AppModule } from '../src/app.module';
import { ChannelsService } from '../src/channels/channels.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { User } from '../src/users/entities/user.entity';

const TEN_GIB = 10737418240;
const TEST_PART_SIZE = 5242880;

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let throttlerStorage: ThrottlerStorageService;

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
});
