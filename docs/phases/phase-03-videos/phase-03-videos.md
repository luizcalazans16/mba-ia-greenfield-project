---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-11-03T22:37:23-0300"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-08T21:47:07-0300"
  docs/phases/phase-03-videos/context.md: "2026-12-08T21:47:07-0300"
  docs/phases/phase-03-videos/validation.md: "2026-12-08T21:48:58-0300"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-08T21:48:45-0300"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-11-03T22:37:23-0300"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver large-video upload straight to S3-compatible storage (up to 10 GiB, the API never carries file bytes), automatic background processing by a dedicated worker (duration/metadata extraction and thumbnail), a unique short URL per video, range-based streaming and download — with object storage, queue and worker running in Docker Compose next to the API.

---

## Step Implementations

### SI-03.1 — Infrastructure: Storage, Queue and Worker Services, Dependencies and Configuration

**Description:** Add the new runtime pieces and their configuration: MinIO (+ one-shot bucket init), Redis and the `video-worker` container in `compose.yaml`; ffmpeg in the dev image; the new npm dependencies; `storage`, `queue` and `video` config namespaces validated by Joi; and a minimal worker entrypoint so the container boots. Per `phase-03-videos/TD-01`, `TD-03`, `TD-04`, `TD-09`.

**Technical actions:**

- Install `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `bullmq`, `@nestjs/bullmq`, `ioredis` at the versions in `library-refs.md`.
- `Dockerfile.dev`: `apt install -y procps curl ffmpeg`.
- `compose.yaml`:
  - `minio`: `cgr.dev/chainguard/minio@sha256:b76ffa2a…` (full digest from TD-03), `command: ["server", "/data", "--console-address", ":9001"]`, ports `9000`/`9001`, `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`, `MINIO_API_STALE_UPLOADS_EXPIRY=24h` (TD-09), `MINIO_API_CORS_ALLOW_ORIGIN=*`, named volume, healthcheck against `/minio/health/live`.
  - `minio-init`: `cgr.dev/chainguard/minio-client@sha256:56fc06cf…`, waits for `minio` healthy, runs `mc alias set local http://minio:9000 …` and `mc mb --ignore-existing local/streamtube`; exits 0.
  - `redis`: `redis:7-alpine`, `command: ["redis-server", "--maxmemory-policy", "noeviction"]`, port `6379`, healthcheck `redis-cli ping`.
  - `video-worker`: same build/volume as `nestjs-api`, `command: npm run start:worker:dev`, `restart: unless-stopped`, depends on `db` healthy, `redis` healthy, `minio-init` completed successfully.
  - `nestjs-api`: adds `depends_on` on `redis` (healthy) and `minio-init` (completed successfully).
- Create `src/config/storage.config.ts` (`registerAs('storage')` → `{ endpoint, publicEndpoint, region, accessKey, secretKey, bucket, presignExpirationSeconds }`), `src/config/queue.config.ts` (`'queue'` → `{ host, port }`), `src/config/video.config.ts` (`'video'` → `{ maxSizeBytes, uploadPartSizeBytes, processingAttempts, processingBackoffMs }`); add all to `ConfigModule.forRoot({ load })`.
- Extend `src/config/env.validation.ts` with defaults: `S3_ENDPOINT=http://minio:9000`, `S3_PUBLIC_ENDPOINT=http://localhost:9000`, `S3_REGION=us-east-1`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET=streamtube`, `S3_PRESIGN_EXPIRATION_SECONDS=3600`, `REDIS_HOST=redis`, `REDIS_PORT=6379`, `VIDEO_MAX_SIZE_BYTES=10737418240`, `VIDEO_UPLOAD_PART_SIZE_BYTES=67108864` (`min(5242880)`), `VIDEO_PROCESSING_ATTEMPTS=3`, `VIDEO_PROCESSING_BACKOFF_MS=5000`. Update `.env.example`.
- Worker build: `nest-cli.worker.json` (`entryFile: "worker"`, `compilerOptions.tsConfigPath: "tsconfig.worker.json"`), `tsconfig.worker.json` (extends `tsconfig.build.json`, `outDir: ./dist-worker`). Scripts `start:worker:dev` (`nest start --watch --config nest-cli.worker.json`) and `start:worker` (`node dist-worker/worker`). Separate `outDir` is required: API and worker build in the same volume and `deleteOutDir` would otherwise delete each other's output. Ignore `dist-worker` in `.gitignore` and ESLint.
- Create `src/worker.ts` — `NestFactory.createApplicationContext(WorkerModule)` + `enableShutdownHooks()`; `src/video-worker/worker.module.ts` initially imports only the config module (completed in SI-03.7).
- Create `src/test/setup-test-env.ts` — sets `S3_PUBLIC_ENDPOINT = S3_ENDPOINT` (tests run inside the container and must reach presigned URLs) and `VIDEO_UPLOAD_PART_SIZE_BYTES = 5242880`; register it after `dotenv/config` in the Jest `setupFiles` of both `package.json` and `test/jest-e2e.json`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` | Integration | Video/storage/queue defaults applied (`VIDEO_MAX_SIZE_BYTES === 10737418240`, `S3_BUCKET === 'streamtube'`); `VIDEO_UPLOAD_PART_SIZE_BYTES` below 5 MiB is rejected |

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d --build` brings up `db`, `mailpit`, `minio`, `redis`, `nestjs-api` and `video-worker` running/healthy, and `minio-init` exits 0 after creating bucket `streamtube`
- `docker compose exec nestjs-api ffprobe -version` exits 0
- `docker compose logs video-worker` shows the worker context started without errors
- Env validation rejects a part size below 5 MiB

---

### SI-03.2 — Storage Module (S3-compatible)

**Description:** A `StorageService` wrapping the two S3 clients (internal and public-presign) with the operations the upload, worker and playback flows need. Per `phase-03-videos/TD-02`, `TD-03`, `TD-07`.

**Technical actions:**

- Create `src/storage/storage.service.ts` — two `S3Client` instances (`forcePathStyle: true`): internal on `storage.endpoint`, presign on `storage.publicEndpoint`. Methods:
  - `createMultipartUpload(key, contentType): Promise<string>` (UploadId)
  - `presignUploadPart(key, uploadId, partNumber): Promise<string>` (presign client, `expiresIn = presignExpirationSeconds`)
  - `completeMultipartUpload(key, uploadId, parts: { partNumber; etag }[]): Promise<void>` (parts sorted ascending)
  - `abortMultipartUpload(key, uploadId): Promise<void>`
  - `headObject(key): Promise<{ contentLength: number; contentType?: string }>`
  - `getObjectStream(key, range?: { start; end }): Promise<Readable>`
  - `putObject(key, body: Buffer, contentType): Promise<void>`
  - `deleteObject(key): Promise<void>`
  - `presignGetObject(key, opts?: { contentDisposition?: string; internal?: boolean }): Promise<string>` — `internal: true` signs with the internal client (worker's ffmpeg input).
- S3 errors `InvalidPart` / `InvalidPartOrder` → `InvalidUploadException`; `NoSuchUpload` → `UploadExpiredException` (domain exceptions added to `src/common/exceptions/domain.exception.ts`). Other errors propagate.
- Create `src/storage/storage.module.ts` exporting `StorageService`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.integration-spec.ts` | Integration (real MinIO) | Multipart round-trip: create → presign 2 parts → HTTP `PUT` (5 MiB + 10 bytes) returns `ETag` → complete → `headObject` size 5242890; ranged `getObjectStream` returns the exact bytes; wrong ETag → `InvalidUploadException`; unknown upload id → `UploadExpiredException`; `presignGetObject` with disposition contains `response-content-disposition` |
| `src/storage/storage.module.spec.ts` | Unit | Module compiles with `storageConfig` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- A client can upload parts directly to MinIO using URLs returned by `presignUploadPart` and complete the object
- Ranged reads return exactly the requested bytes
- Storage failures relevant to the upload flow surface as domain exceptions

---

### SI-03.3 — Video Entity, Migration and Unique Slug

**Description:** The `videos` table linked to `channels`, the status enum and the slug generator. Per `phase-03-videos/TD-06`, `TD-08`.

**Technical actions:**

- Create `src/videos/video-status.enum.ts` — `VideoStatus { DRAFT='draft', PROCESSING='processing', READY='ready', FAILED='failed' }`.
- Create `src/videos/entities/video.entity.ts` — columns per Data Model; `@ManyToOne(() => Channel, { onDelete: 'CASCADE' })` + `@JoinColumn({ name: 'channel_id' })`; `bigint`/`numeric` columns with a number transformer.
- Create `src/videos/video-slug.util.ts` — `generateVideoSlug(): string` = `crypto.randomBytes(8).toString('base64url')` (11 chars).
- Create `src/common/database/pg-errors.ts` — `isUniqueViolation(err: unknown, constraintOrColumn?: string): boolean` (`QueryFailedError` with `code === '23505'`).
- Generate migration `src/database/migrations/<ts>-CreateVideos.ts` with `npm run migration:generate`; run it.
- `src/test/create-test-data-source.ts` — `cleanAllTables` deletes `"videos"` first.
- `src/database/migrations.integration-spec.ts` — include the new migration and entity.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/video-slug.util.spec.ts` | Unit | 11-char `[A-Za-z0-9_-]`; 1000 calls → 1000 distinct values |
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | `size_bytes` 10737418240 round-trips as `number`; `duration_seconds` 2.04 round-trips as number; default status `draft`; duplicate slug → unique violation detected by `isUniqueViolation`; deleting the channel cascades to its videos |
| `src/database/migrations.integration-spec.ts` | Integration | Migrations apply and revert cleanly including `CreateVideos` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates `videos` with FK to `channels` and unique `slug`
- Large sizes and fractional durations are read back as numbers

---

### SI-03.4 — Start Upload: Pre-register Draft Video (`POST /videos`)

**Description:** Authenticated users start an upload: the API creates the multipart upload, registers the video as `draft` with a unique slug and returns the part plan. Per `phase-03-videos/TD-02`, `TD-06`, `TD-08`.

**Technical actions:**

- `src/channels/channels.service.ts` — add `findByUserId(userId): Promise<Channel>` (throws `ChannelNotFoundException`).
- Create `src/videos/dto/initiate-upload.dto.ts` — `title` (1..100), `filename` (1..255), `size_bytes` (int, 1..10737418240), `content_type` ∈ {`video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`}.
- Create `src/videos/videos.service.ts` — `initiateUpload(userId, dto)`: reject `size_bytes > video.maxSizeBytes` (`VideoTooLargeException`); generate id (`crypto.randomUUID()`); `createMultipartUpload('videos/{id}/original')`; insert row (`status draft`, `part_size_bytes`, `part_count = ceil(size/part)`) retrying slug up to 5× on unique violation of `slug`; on insert failure abort the multipart upload and rethrow.
- Create `src/videos/videos.controller.ts` (`@Controller('videos')`, `@SkipThrottle()`), `src/videos/videos.module.ts` (imports `TypeOrmModule.forFeature([Video])`, `ChannelsModule`, `StorageModule`); import `VideosModule` in `AppModule`.
- Add `ChannelNotFoundException`, `VideoTooLargeException` to `domain.exception.ts`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | `part_count` 160 for 10 GiB @ 64 MiB and 1 for 100 bytes; size above config limit → `VideoTooLargeException`; insert failure aborts the multipart upload and rethrows; slug collision retried |
| `src/videos/videos.service.integration-spec.ts` | Integration (DB + MinIO) | Row persisted as `draft` with the user's `channel_id`, `storage_key = videos/{id}/original`, non-null `upload_id` |
| `src/channels/channels.service.integration-spec.ts` | Integration | `findByUserId` returns the channel / throws for unknown user |
| `src/videos/videos.module.spec.ts` | Unit | Module compiles |
| `test/videos.e2e-spec.ts` | E2E | No token → 401; valid → 201 with contract shape; `size_bytes = 10737418240` → 201 with `part_count = 2048` (5 MiB test parts); `10737418241` → 400 `VALIDATION_ERROR`; `content_type: application/pdf` → 400 |

**Dependencies:** SI-03.2, SI-03.3

**Acceptance criteria:**

- Starting an upload creates exactly one `draft` video owned by the caller's channel and an open multipart upload
- 10 GiB is accepted; anything larger is rejected before touching storage

---

### SI-03.5 — Presigned Parts, Completion and Processing Enqueue

**Description:** Owners obtain presigned part URLs (also the resume path), complete the upload, and the API moves the video to `processing` and publishes a job. Per `phase-03-videos/TD-01`, `TD-02`, `TD-08`, `TD-09`.

**Technical actions:**

- Create `src/queue/queue.constants.ts` — `VIDEO_PROCESSING_QUEUE = 'video-processing'`, `PROCESS_VIDEO_JOB = 'process-video'`, `interface ProcessVideoJobData { videoId: string }`.
- Create `src/queue/queue.module.ts` — `BullModule.forRootAsync` from `queueConfig` + `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`, exported.
- Create `src/videos/video-processing.producer.ts` — `enqueue(videoId)` → `queue.add(PROCESS_VIDEO_JOB, { videoId }, { jobId: videoId, attempts, backoff: { type: 'exponential', delay }, removeOnComplete: true, removeOnFail: 100 })`.
- DTOs `src/videos/dto/presign-parts.dto.ts` (`part_numbers`: 1..100 ints ≥ 1) and `src/videos/dto/complete-upload.dto.ts` (`parts`: `{ part_number, etag }[]`, 1..10000).
- `VideosService.presignParts(userId, videoId, partNumbers)`: video exists (`VideoNotFoundException`), owned (`VideoNotOwnedException`), `draft` (`InvalidVideoStatusException`), every number ≤ `part_count` (`InvalidUploadException`).
- `VideosService.completeUpload(userId, videoId, parts)`: ownership and `draft` checks; part numbers must be exactly `1..part_count` (else `InvalidUploadException`, storage not called); `completeMultipartUpload`; on `UploadExpiredException` mark `failed` (`processing_error: 'upload expired'`) and throw `InvalidUploadException`; `headObject` size ≠ `size_bytes` → `deleteObject`, mark `failed` (`'size mismatch'`), throw `InvalidUploadException`; conditional `UPDATE … SET status='processing', upload_id=NULL WHERE id=$1 AND status='draft'` (0 rows → `InvalidVideoStatusException`); `enqueue(videoId)`.
- Controller routes `POST /videos/:id/upload/parts` (200) and `POST /videos/:id/upload/complete` (200), `ParseUUIDPipe` on `:id`.
- Add `VideoNotFoundException`, `VideoNotOwnedException`, `InvalidVideoStatusException`, `InvalidUploadException`, `UploadExpiredException` to `domain.exception.ts`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/video-processing.producer.spec.ts` | Unit | `queue.add` called with job name, payload and exact options from config |
| `src/videos/videos.service.spec.ts` | Unit | Not owner → `VideoNotOwnedException`; not draft → `InvalidVideoStatusException`; parts `[1,3]` of 3 → `InvalidUploadException` and storage not called; expired upload → `failed` + `InvalidUploadException`; size mismatch → object deleted + `failed`; happy path enqueues after the status update |
| `src/queue/queue.module.spec.ts` | Unit | Module compiles with `queueConfig` |
| `test/videos.e2e-spec.ts` | E2E | Other user's token → 403 `VIDEO_NOT_OWNED`; `part_numbers: [0]` → 400; last part of the 10 GiB draft presigns and `part_count + 1` → 400 `INVALID_UPLOAD`; PUT on returned URLs → 200 with ETag; complete → 200 `processing`, row has `upload_id` null and a job exists in Redis; second complete → 409 `INVALID_VIDEO_STATUS` |

**Dependencies:** SI-03.4

**Acceptance criteria:**

- File bytes go client → MinIO only; the API signs and completes
- A completed upload is `processing` and has exactly one queued job (`jobId = videoId`)
- Incomplete, expired or size-mismatched uploads never reach `processing`

---

### SI-03.6 — FFmpeg Service (probe and thumbnail)

**Description:** Thin, testable wrapper around the `ffprobe`/`ffmpeg` binaries reading from a URL. Per `phase-03-videos/TD-05`.

**Technical actions:**

- Create `src/video-worker/ffmpeg.service.ts` — `probe(input): Promise<VideoProbeResult>` (`ffprobe -v error -print_format json -show_format -show_streams <input>`; picks first video/audio streams; parses `r_frame_rate`); throws `VideoProbeError` when no video stream or duration. `extractThumbnail(input, atSeconds): Promise<Buffer>` (`ffmpeg -ss <t> -i <input> -frames:v 1 -vf scale=640:-2 -f image2pipe -vcodec mjpeg pipe:1`). `execFile` with argument arrays, 120 s timeout, bounded `maxBuffer`.
- Create `src/test/video-fixture.ts` — `createSampleVideo(seconds)`: ffmpeg `testsrc` + `sine`, H.264/AAC MP4 in a temp dir.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/video-worker/ffmpeg.service.integration-spec.ts` | Integration (real ffmpeg + MinIO) | 2 s sample → duration ≈ 2, 320×240, `h264`/`aac`; text file → `VideoProbeError`; thumbnail starts with JPEG magic `FF D8`; probe over a presigned internal MinIO URL works |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Metadata and thumbnail are extracted from an HTTP URL without downloading the file to disk

---

### SI-03.7 — Video Worker (consumer, processing, status transitions)

**Description:** The `video-worker` consumes `video-processing` jobs, extracts metadata and thumbnail, and finalizes the status with bounded retries. Per `phase-03-videos/TD-04`, `TD-05`, `TD-08`.

**Technical actions:**

- Create `src/database/typeorm-options.ts` — `buildTypeOrmOptions(db)` shared by `AppModule` and `WorkerModule` (keeps `databaseConfig` the single source).
- Create `src/video-worker/video-processing.service.ts` — `process(videoId)`: load video; return (log) if missing or not `processing`; `presignGetObject(storage_key, { internal: true })`; `probe`; thumbnail at `min(duration × 0.1, duration)`; `putObject('videos/{id}/thumbnail.jpg', jpeg, 'image/jpeg')`; conditional `UPDATE … SET status='ready', duration_seconds, metadata, thumbnail_key, processed_at=now() WHERE id AND status='processing'`. `markFailed(videoId, message)` — message truncated to 1000 chars, `WHERE status='processing'`.
- Create `src/video-worker/video.processor.ts` — `@Processor(VIDEO_PROCESSING_QUEUE) extends WorkerHost`; `process(job)` calls the service; on error, if `job.attemptsMade + 1 >= job.opts.attempts` → `markFailed` and resolve (logged), else rethrow for BullMQ retry.
- Complete `WorkerModule`: `ConfigModule.forRoot` (same load/schema as App), `TypeOrmModule.forRootAsync(buildTypeOrmOptions)`, `TypeOrmModule.forFeature([Video])`, `StorageModule`, `QueueModule`; providers `FfmpegService`, `VideoProcessingService`, `VideoProcessor`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/video-worker/video.processor.spec.ts` | Unit | Attempt 1/3 failing rethrows without `markFailed`; attempt 3/3 calls `markFailed(videoId, message)` and resolves |
| `src/video-worker/video-processing.service.integration-spec.ts` | Integration (DB + MinIO + ffmpeg) | Uploaded sample → `ready`, duration ≈ 2, `metadata.width 320`, thumbnail object is `image/jpeg`; unknown id resolves; `ready` video untouched; random bytes → throws `VideoProbeError` |
| `src/video-worker/worker.module.spec.ts` | Unit | Worker module compiles |
| `test/videos.e2e-spec.ts` | E2E (requires `video-worker` running) | Real upload → complete → polling `GET /videos/:slug` reaches `ready` with duration/metadata; random bytes reach `failed` with `processing_error` after retries |

**Dependencies:** SI-03.5, SI-03.6

**Acceptance criteria:**

- Every completed upload ends in `ready` (with duration, metadata and thumbnail) or `failed` (with error) — never stuck in `processing`
- Duplicate or stale jobs never overwrite a finished video

---

### SI-03.8 — Metadata, Streaming, Download and Thumbnail by Slug

**Description:** Public read endpoints keyed by the unique slug. Per `phase-03-videos/TD-06`, `TD-07`; AMB-1 resolution (link-only access in this phase).

**Technical actions:**

- Create `src/videos/range.util.ts` — `parseRangeHeader(header, size)` → `{ start, end }` | `'unsatisfiable'` | `null` (absent, malformed or multi-range → full response).
- Create `src/videos/content-disposition.util.ts` — `buildAttachmentDisposition(filename)` → `attachment; filename="<ascii>"; filename*=UTF-8''<encoded>`.
- `VideosService.findBySlug(slug)` (`VideoNotFoundException`) and `toPublicView(video)`.
- Create `src/videos/video-playback.service.ts` — `openStream(slug, range?)` → `{ status: 200|206, headers, stream }` (`Accept-Ranges`, `Content-Type`, `Content-Length`, `Content-Range`), `RangeNotSatisfiableException` (416) when unsatisfiable; `getDownloadUrl(slug)` (presigned with attachment disposition); `getThumbnailUrl(slug)`. All require `ready` (`VideoNotReadyException`).
- Controller: `@Public()` `GET /videos/:slug`, `GET /videos/:slug/stream` (`@Res({ passthrough: true })` + `StreamableFile`), `GET /videos/:slug/download` and `GET /videos/:slug/thumbnail` (302 redirect).
- Add `VideoNotReadyException`, `RangeNotSatisfiableException` to `domain.exception.ts`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/range.util.spec.ts` | Unit | `bytes=0-99`, `bytes=900-`, `bytes=-100`, end clamped, `bytes=1000-` unsatisfiable, malformed/multi-range → null |
| `src/videos/content-disposition.util.spec.ts` | Unit | Quotes escaped; non-ASCII percent-encoded in `filename*` |
| `src/videos/video-playback.service.spec.ts` | Unit | Not ready → `VideoNotReadyException`; 206 headers for a range; unsatisfiable → 416 exception |
| `test/videos.e2e-spec.ts` | E2E | `Range: bytes=0-99` → 206 with matching bytes; no Range → 200 full body; `bytes=<size>-` → 416; 15 consecutive range requests all 206 (throttler skipped); download → 302 and following it yields `attachment` + same bytes; thumbnail → 302 → `image/jpeg`; draft stream → 409 `VIDEO_NOT_READY`; unknown slug → 404; two uploads → distinct slugs |

**Dependencies:** SI-03.7

**Acceptance criteria:**

- Playback starts from any byte offset without downloading the whole file
- Users can download the original file with its name
- Each video is addressable by a unique 11-char slug

---

### SI-03.9 — Documentation and OpenAPI

**Description:** Bring AI/project docs and the committed OpenAPI spec in line with the delivered code.

**Technical actions:**

- Root `CLAUDE.md`: Message Queue = BullMQ on Redis; Video Worker = `video-worker` container.
- `nestjs-project/CLAUDE.md`: "Videos (Phase 03)" section — services/ports, endpoints, status lifecycle, storage keys and the two S3 endpoints, `@SkipThrottle`, worker build, test prerequisites.
- `docs/diagrams/software-arch.mermaid`: queue container named.
- `npm run openapi:export` → `nestjs-project/openapi.json` lists `/videos` paths.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/openapi-export.integration-spec.ts` | Integration | Exported spec still valid and contains the video paths |

**Dependencies:** SI-03.8

**Acceptance criteria:**

- Every file path and route cited in the CLAUDE.md files exists in the code

---

## Technical Specifications

### Data Model

#### Video (`videos`)

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK (generated in the service before insert — storage key depends on it) |
| channel_id | uuid | FK → `channels(id)` ON DELETE CASCADE, not null, indexed |
| slug | varchar(11) | unique, not null (`^[A-Za-z0-9_-]{11}$`) |
| title | varchar(100) | not null |
| status | enum `videos_status_enum` (`draft`, `processing`, `ready`, `failed`) | not null, default `draft` |
| original_filename | varchar(255) | not null |
| content_type | varchar(100) | not null |
| size_bytes | bigint | not null (number transformer) |
| part_size_bytes | integer | not null |
| part_count | integer | not null |
| storage_key | varchar(255) | not null (`videos/{id}/original`) |
| upload_id | varchar(1024) | nullable (cleared on completion) |
| thumbnail_key | varchar(255) | nullable (`videos/{id}/thumbnail.jpg` when ready) |
| duration_seconds | numeric(10,3) | nullable (number transformer) |
| metadata | jsonb | nullable — `{ width, height, video_codec, audio_codec, format_name, bit_rate, frame_rate }` |
| processing_error | text | nullable (≤ 1000 chars) |
| processed_at | timestamptz | nullable |
| created_at / updated_at | timestamptz | default now() |

**Relations:** `Video` many-to-one `Channel` (a channel has many videos).
**Indexes:** unique on `slug`; index on `channel_id`.

### API Contracts

#### POST /videos (SI-03.4)

**Auth:** Bearer access token.
**Request body:** `title` string 1..100; `filename` string 1..255; `size_bytes` integer 1..10737418240; `content_type` ∈ `video/mp4 | video/webm | video/quicktime | video/x-matroska`.
**Response 201:** `{ id: uuid, slug: string, status: "draft", upload_id: string, part_size_bytes: number, part_count: number }`
**Errors:** 400 `VALIDATION_ERROR`; 401 (no/invalid token); 404 `CHANNEL_NOT_FOUND`; 413 `VIDEO_TOO_LARGE` (config limit lower than DTO max).

#### POST /videos/:id/upload/parts (SI-03.5)

**Auth:** Bearer, owner. **Request body:** `{ part_numbers: integer[] }` (1..100 items, each ≥ 1).
**Response 200:** `{ parts: [{ part_number: number, url: string }] }` — URLs expire after `S3_PRESIGN_EXPIRATION_SECONDS`; client `PUT`s the raw part bytes and keeps each response `ETag`. Calling again for missing parts is the resume path.
**Errors:** 400 `VALIDATION_ERROR` / `INVALID_UPLOAD` (part number > `part_count`); 403 `VIDEO_NOT_OWNED`; 404 `VIDEO_NOT_FOUND`; 409 `INVALID_VIDEO_STATUS`.

#### POST /videos/:id/upload/complete (SI-03.5)

**Auth:** Bearer, owner. **Request body:** `{ parts: [{ part_number: integer, etag: string }] }` covering exactly `1..part_count`.
**Response 200:** `{ id, slug, status: "processing" }`
**Errors:** 400 `VALIDATION_ERROR` / `INVALID_UPLOAD` (missing/extra parts, rejected ETag, size mismatch, expired upload); 403 `VIDEO_NOT_OWNED`; 404 `VIDEO_NOT_FOUND`; 409 `INVALID_VIDEO_STATUS`.

#### GET /videos/:slug (SI-03.8)

**Auth:** Public. **Response 200:** `{ id, slug, title, status, size_bytes, content_type, duration_seconds, metadata, processing_error, created_at, processed_at }`. **Errors:** 404 `VIDEO_NOT_FOUND`.

#### GET /videos/:slug/stream (SI-03.8)

**Auth:** Public. **Request headers:** optional `Range: bytes=start-end | start- | -suffix`.
**Response:** 206 with `Content-Range: bytes s-e/size`, or 200 full body; always `Accept-Ranges: bytes`, `Content-Type`, `Content-Length`.
**Errors:** 404 `VIDEO_NOT_FOUND`; 409 `VIDEO_NOT_READY`; 416 `RANGE_NOT_SATISFIABLE`.

#### GET /videos/:slug/download (SI-03.8)

**Auth:** Public. **Response 302:** `Location` = presigned URL with `response-content-disposition=attachment; filename=…`. **Errors:** 404, 409 `VIDEO_NOT_READY`.

#### GET /videos/:slug/thumbnail (SI-03.8)

**Auth:** Public. **Response 302:** `Location` = presigned JPEG URL. **Errors:** 404, 409 `VIDEO_NOT_READY`.

### Authorization Matrix

| Endpoint | Anonymous | Authenticated | Owner |
|----------|-----------|---------------|-------|
| POST /videos | ✗ | ✓ | — (creates in caller's channel) |
| POST /videos/:id/upload/parts | ✗ | ✗ (403) | ✓ |
| POST /videos/:id/upload/complete | ✗ | ✗ (403) | ✓ |
| GET /videos/:slug | ✓ | ✓ | ✓ |
| GET /videos/:slug/stream | ✓ | ✓ | ✓ |
| GET /videos/:slug/download | ✓ | ✓ | ✓ |
| GET /videos/:slug/thumbnail | ✓ | ✓ | ✓ |

Owner = `channel.user_id === jwt.sub`. Reads are link-only in this phase (no listing); visibility rules come in Phase 04 (AMB-1). `VideosController` is `@SkipThrottle()` (per `phase-03-videos/TD-07`).

### Error Catalog

Format inherited from Phase 02: `{ statusCode, error, message }`.

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| CHANNEL_NOT_FOUND | 404 | `POST /videos` by a user without channel |
| VIDEO_TOO_LARGE | 413 | `size_bytes` above `VIDEO_MAX_SIZE_BYTES` |
| VIDEO_NOT_FOUND | 404 | Unknown video id or slug |
| VIDEO_NOT_OWNED | 403 | parts/complete on another channel's video |
| INVALID_VIDEO_STATUS | 409 | parts/complete when status ≠ `draft` (includes a second complete) |
| INVALID_UPLOAD | 400 | Part number > `part_count`, parts ≠ `1..part_count`, ETag rejected, size mismatch, expired multipart upload |
| VIDEO_NOT_READY | 409 | stream/download/thumbnail when status ≠ `ready` |
| RANGE_NOT_SATISFIABLE | 416 | `Range` start ≥ size |
| VALIDATION_ERROR | 400 | DTO validation (inherited) |

### Events/Messages

#### video-processing / process-video

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideoProcessingProducer.enqueue` called by `VideosService.completeUpload` after `draft → processing` (per `phase-03-videos/TD-01`, `TD-08`)
**Consumer:** `VideoProcessor` (`@Processor('video-processing')`, `WorkerHost`) in the `video-worker` container (per `phase-03-videos/TD-04`)
**Trigger:** a multipart upload is completed and the object size matches the declared size
**Options:** `jobId = videoId`, `attempts = VIDEO_PROCESSING_ATTEMPTS (3)`, `backoff { type: 'exponential', delay: VIDEO_PROCESSING_BACKOFF_MS (5000) }`, `removeOnComplete: true`, `removeOnFail: 100`
**Delivery semantics:** at-least-once; the consumer is idempotent (acts only on `processing` rows via conditional updates) (per `phase-03-videos/TD-08`)

---

## Dependency Map

```
SI-03.1 (no deps)
├── SI-03.2
├── SI-03.3
└── SI-03.6

SI-03.2 + SI-03.3
└── SI-03.4
    └── SI-03.5

SI-03.5 + SI-03.6
└── SI-03.7
    └── SI-03.8
        └── SI-03.9
```

Linearized implementation order: SI-03.1 → SI-03.2, SI-03.3, SI-03.6 (parallel) → SI-03.4 → SI-03.5 → SI-03.7 → SI-03.8 → SI-03.9

## Deliverables

- [ ] Upload de até 10GB funcional — multipart direto ao storage com URLs pré-assinadas; API nunca recebe os bytes
- [ ] Pré-cadastro automático do vídeo como `draft` ao iniciar o upload
- [ ] Processamento automático do vídeo — worker BullMQ extrai duração/metadados e gera thumbnail
- [ ] Ciclo `draft → processing → ready | failed` refletido no banco, com retries e falha registrada
- [ ] Streaming funcionando — `206 Partial Content` com `Range`
- [ ] Download do vídeo via URL pré-assinada com `attachment`
- [ ] URLs únicas geradas — slug de 11 caracteres com índice único
- [ ] MinIO, Redis e `video-worker` subindo via `docker compose`
- [ ] Migration `CreateVideos` com a tabela ligada a `channels`
- [ ] Definition of Done: `npm test`, `npm run test:e2e`, `npx tsc --noEmit`, `npm run lint` verdes
- [ ] `CLAUDE.md` atualizado com a seção de vídeos
