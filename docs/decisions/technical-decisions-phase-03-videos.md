---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-08
scope_description: "Backend foundation for video upload and processing: object storage usage, processing queue, direct-to-storage multipart upload up to 10GB, video worker (ffprobe/ffmpeg), unique video URL, range streaming, download and the video status lifecycle."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — receives the videos module (upload orchestration, metadata, streaming, download), the storage and queue modules, the video worker entrypoint and the new Compose services (object storage, queue broker, worker).
- `next-frontend/` — no open decision in this document: the challenge for this phase is backend-only and the video UI (upload screen, player) is delivered in Phases 04/05.

Installed stack checked in `nestjs-project/package.json`: NestJS 11, TypeORM 0.3.28, PostgreSQL 17, `@nestjs/config` 4 + Joi, `@nestjs/throttler` 6 (global `APP_GUARD`), Node 25 (`Dockerfile.dev`). Library versions current on 2026-12-08 (`npm view`): `bullmq` 6.7.13, `@nestjs/bullmq` 12.0.2 (peer `bullmq ^3||^4||^5||^6`, `@nestjs/* ^10||^11||^12`), `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` 3.1187.0.

---

## TD-01: Processing Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The project plan leaves the message queue as "TBD" (`docs/diagrams/software-arch.mermaid`, `CLAUDE.md`). Video processing (ffprobe + thumbnail) is slow and must run outside the request cycle, survive API restarts, retry transient failures and never be processed twice in parallel for the same video. The choice defines a new Compose service and the producer/consumer API used by the API and the worker.

**Options:**

### Option A: BullMQ + Redis (`bullmq` + `@nestjs/bullmq`)
- Redis-backed job queue with first-party NestJS integration (`BullModule.forRootAsync`, `@Processor` + `WorkerHost`, `@InjectQueue`). Retries (`attempts`) and exponential `backoff` are job options; a custom `jobId` deduplicates jobs.
- **Pros:** Official Nest package, smallest amount of glue code; retries/backoff/dedup built in; Redis 7 is a small, well-known container; `removeOnComplete`/`removeOnFail` keep Redis bounded.
- **Cons:** New infra (Redis) to operate; Redis must run with `maxmemory-policy noeviction` or jobs can be silently evicted. BullMQ 6 made `ioredis` an optional peer dependency, so it must be installed explicitly.

### Option B: RabbitMQ (`amqplib` / `@golevelup/nestjs-rabbitmq`)
- AMQP broker with durable queues; the worker consumes and acks messages.
- **Pros:** Mature broker, rich routing (exchanges), language-agnostic consumers.
- **Cons:** No built-in delayed retry with backoff (needs DLX + TTL queues or a plugin); heavier container; no first-party NestJS module (microservices transport lacks per-message retry policy); more code for the same feature set.

### Option C: Postgres-backed queue (pg-boss, or BullMQ's PostgreSQL backend)
- Jobs stored in tables of the existing PostgreSQL 17; workers poll with `SKIP LOCKED`.
- **Pros:** Zero new infrastructure; job insert can share the transaction that changes the video status.
- **Cons:** Polling load on the main database; no first-party Nest module for pg-boss; BullMQ's Postgres backend is recent and less battle-tested than its Redis backend; the architecture diagram expects a dedicated Message Queue container.

### Option D: SQS (ElasticMQ locally)
- Managed AWS queue, emulated by ElasticMQ in Compose.
- **Pros:** Natural pairing with S3 in production.
- **Cons:** Visibility-timeout based retries without backoff control; emulator differs from the real service; no Nest module; vendor lock-in for a project that targets S3-compatible storage, not AWS specifically.

**Recommendation:** **Option A (BullMQ + Redis)** — `@nestjs/bullmq` 12 supports the installed NestJS 11, and retries with exponential backoff plus `jobId` dedup cover the failure semantics of TD-08 without custom code; Redis is a single lightweight Compose service.

**Libraries:** bullmq, @nestjs/bullmq, ioredis

**Decision:** A — BullMQ 6 + `@nestjs/bullmq` 11 + `ioredis` 5 (versions per `library-refs.md`), Redis 7 (`redis:7-alpine`, `--maxmemory-policy noeviction`). Queue `video-processing`, job `process-video`, payload `{ videoId }`.

---

## TD-02: Large File Upload Strategy (up to 10GB)

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** A 10GB body must never be held by the API process (memory, open connections, request timeouts). `docs/project-plan.md` § Pontos de Atenção also asks that the upload "permita retomar em caso de falha de conexão". Depends on TD-03 (storage layout).

**Options:**

### Option A: S3 multipart upload with presigned URLs per part (client → storage)
- API creates the multipart upload and returns `upload_id`, `part_size_bytes`, `part_count`; client asks the API for presigned `UploadPart` URLs, PUTs each part directly to storage, then calls the API to complete with the `{ part_number, etag }` list.
- **Pros:** The file never crosses the API; parallel parts; resume = re-request URLs for missing parts while the multipart upload is open (storage keeps uploaded parts); works up to 5 TiB / 10,000 parts.
- **Cons:** Client logic is more complex (part slicing, ETags); storage CORS must expose `ETag`; abandoned multipart uploads keep storage until aborted.

### Option B: Single presigned PUT
- One presigned `PutObject` URL for the whole file.
- **Pros:** Simplest client.
- **Cons:** S3 single PUT is limited to 5GB — cannot satisfy 10GB; no resume.

### Option C: tus / resumable upload through the API
- API implements the tus protocol and writes chunks to storage.
- **Pros:** Standard resumable protocol, good client libraries.
- **Cons:** Every byte still flows through the API (CPU, bandwidth, disk); new dependency; duplicates what S3 multipart already provides.

### Option D: Streaming the body through the API (`multipart/form-data`) — discarded
- **Cons:** Holds the API for the full transfer; this is exactly what the phase forbids. Listed only to record it was rejected.

**Recommendation:** **Option A** — S3 multipart with presigned part URLs is the only option that keeps the API out of the data path and still supports 10GB and resume; the API only creates, signs and completes the multipart upload.

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

**Decision:** A — fixed part size `VIDEO_UPLOAD_PART_SIZE_BYTES` (default 64 MiB = 67108864; minimum 5 MiB by S3 rules) → 10 GiB = 160 parts. Size limit `VIDEO_MAX_SIZE_BYTES` = 10737418240 bytes, inclusive, validated on the initiate request and re-checked against the real object size (`HeadObject`) on completion.

---

## TD-03: Object Storage Usage and Local Image

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** S3-compatible storage is given (MinIO locally, S3 in production). Open points are layout, client wiring and which MinIO image can still be run. Presigned URLs embed the host in the SigV4 signature, so a URL signed for `minio:9000` does not open on the developer's browser and a URL signed for `localhost:9000` is not reachable from inside containers.

**Options:**

### Option A: Single bucket, per-video key prefix, two S3 clients
- Bucket `streamtube`; keys `videos/{videoId}/original` and `videos/{videoId}/thumbnail.jpg`. One client on `S3_ENDPOINT` (internal) for server-side calls; one client on `S3_PUBLIC_ENDPOINT` only for presigning URLs handed to clients. `forcePathStyle: true`. Bucket created by a one-shot `minio-init` service (`mc mb --ignore-existing`).
- **Pros:** One bucket to configure (CORS, lifecycle); deleting a video is one prefix; signatures valid for whoever uses the URL.
- **Cons:** Two clients to configure; one public endpoint env var.

### Option B: Separate buckets for videos and thumbnails
- **Pros:** Independent policies (e.g., public thumbnails).
- **Cons:** No current requirement needs different policies; double configuration.

### Option C: Bucket creation on API boot
- **Pros:** No extra Compose service.
- **Cons:** API and worker race to create it; boot-time side effect in application code.

**Recommendation:** **Option A** — one bucket with `videos/{id}/…` keys and two S3 clients (internal endpoint for server calls, public endpoint for presigning) is the simplest layout that satisfies both container-internal and host-side access.

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

**Decision:** A. **Image note:** MinIO stopped publishing community images (minio/minio#21647, Oct 2025) and `minio/minio`/`minio/mc` were removed from Docker Hub in Sept 2026 — verified on 2026-12-08: `docker manifest inspect minio/minio:RELEASE.2025-09-07T16-13-09Z` and the `quay.io` equivalent fail. Use the free Chainguard builds, pinned by digest (Chainguard only offers `latest` for free): `cgr.dev/chainguard/minio@sha256:b76ffa2ab2e8ce1e2616995370c6c512c8acca40643f3c4240be6b1a67ae504c` (MinIO `RELEASE.2026-12-07T00-10-36Z`) and `cgr.dev/chainguard/minio-client@sha256:56fc06cf128a1398407497cadae256989dd244e2d15865cf81fc3c7aa06e3356`. The S3 API is unchanged, so production can swap to AWS S3 by env vars only.

---

## TD-04: Video Worker Execution Model

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The C4 diagram has a separate "Video Worker (FFmpeg)" container. ffmpeg is CPU-bound and must not compete with HTTP request handling. Depends on TD-01.

**Options:**

### Option A: Separate `video-worker` container, same codebase and image
- New entrypoint `src/worker.ts` boots `NestFactory.createApplicationContext(WorkerModule)` (no HTTP server). Same `Dockerfile.dev` (now with ffmpeg) and volume; separate build output dir so API and worker builds do not delete each other's output.
- **Pros:** Process isolation and independent scaling; reuses entities, config, storage and queue modules; one dependency tree.
- **Cons:** Two Nest entrypoints and build configs.

### Option B: Separate package/service with its own `package.json`
- **Pros:** Strict boundary, smallest worker image.
- **Cons:** Duplicates entity/config/storage code or needs a shared package — monorepo tooling the project does not have.

### Option C: Processor inside the API process
- **Pros:** Zero new service.
- **Cons:** ffmpeg load degrades API latency; contradicts the architecture diagram.

**Recommendation:** **Option A** — a separate `video-worker` container running a second Nest entrypoint (`createApplicationContext`) gives process isolation without duplicating entities, config, storage or queue code.

**Libraries:** @nestjs/bullmq

**Decision:** A — Compose service `video-worker` (`command: npm run start:worker:dev`), build via `nest-cli.worker.json` into `dist-worker/`.

---

## TD-05: Metadata Extraction and Thumbnail Generation

**Scope:** Backend

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The worker must read duration/codec/resolution and grab one frame from files up to 10GB. Depends on TD-03 (how the worker reads the file) and TD-04.

**Options:**

### Option A: ffprobe/ffmpeg binaries via `child_process.execFile`, reading a presigned internal URL
- `ffprobe -v error -print_format json -show_format -show_streams <url>`; `ffmpeg -ss <t> -i <url> -frames:v 1 -vf scale=640:-2 -f image2pipe -vcodec mjpeg pipe:1`. ffmpeg reads over HTTP with range requests, so only the needed bytes are fetched. Args are passed as an array (no shell).
- **Pros:** No extra npm dependency; no 10GB temp copy; direct control of args and timeouts.
- **Cons:** Need to parse ffprobe JSON ourselves; binaries installed in the image (`apt install ffmpeg`).

### Option B: `fluent-ffmpeg`
- **Pros:** Fluent API and ffprobe JSON parsing.
- **Cons:** The repository was archived in 2025 and the package is unmaintained; still requires the binaries.

### Option C: Download the object to a temp file first
- **Pros:** Seeking on local disk is fastest.
- **Cons:** 10GB of disk and transfer per job before any work starts.

**Recommendation:** **Option A** — calling the ffprobe/ffmpeg binaries via `execFile` on a presigned internal URL needs no npm dependency (`fluent-ffmpeg` is deprecated on npm) and keeps disk use constant regardless of file size.

**Libraries:** ffmpeg (system package, Debian apt)

**Decision:** A — thumbnail at 10% of the duration (clamped to the duration), JPEG 640px wide, stored at `videos/{id}/thumbnail.jpg`. Metadata persisted: `duration_seconds` plus `metadata` JSON `{ width, height, video_codec, audio_codec, format_name, bit_rate, frame_rate }`. A file without a video stream or duration is a processing failure.

---

## TD-06: Unique Video URL

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** `docs/project-plan.md` § Pontos de Atenção asks for a short URL that never conflicts. The primary key is a UUID (project convention).

**Options:**

### Option A: Random 11-char base64url slug with unique index and retry
- `crypto.randomBytes(8).toString('base64url')` (64 bits, 11 chars); `UNIQUE` index on `slug`; on unique violation (`23505`) regenerate (max 5 tries).
- **Pros:** Short, unguessable, no dependency; the DB index guarantees uniqueness.
- **Cons:** Retry path to implement and test.

### Option B: Expose the UUID
- **Pros:** Nothing to build.
- **Cons:** 36-char URL — not "short".

### Option C: nanoid / hashids
- **Pros:** Ready-made generators.
- **Cons:** Extra dependency for one line of `crypto`; hashids exposes sequential ids.

**Recommendation:** **Option A** — an 11-char base64url slug from `crypto.randomBytes(8)` with a unique index and retry on violation is short and collision-safe with stdlib only.

**Libraries:** —

**Decision:** A — column `slug varchar(11) UNIQUE`; public routes use `/videos/:slug`.

---

## TD-07: Streaming and Download Delivery

**Scope:** Backend

**Capability:** Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Playback must start without downloading the whole file; users must be able to download it. The global `ThrottlerGuard` (10 req/min, Phase 02 TD-08) applies to every route and would break range-based players.

**Options:**

### Option A: API proxies HTTP Range to S3 for stream; 302 to presigned URL for download
- `GET /videos/:slug/stream` forwards `Range` to `GetObject` and answers `206 Partial Content` (or `200` without Range, `416` when unsatisfiable) with `Accept-Ranges: bytes`. `GET /videos/:slug/download` redirects (302) to a presigned GET with `response-content-disposition=attachment`.
- **Pros:** Stable API URL for the player; status check (`ready`) on each request; download bytes go straight from storage.
- **Cons:** Streaming bytes pass through the API (bounded by range size, not the whole file).

### Option B: 302 to presigned URL for both
- **Pros:** No bytes through the API at all.
- **Cons:** Player URL expires mid-session; no control point for future visibility rules (Phase 04).

### Option C: HLS/DASH
- **Pros:** Adaptive bitrate.
- **Cons:** Requires transcoding — out of this phase's scope.

**Recommendation:** **Option A** — proxying `Range` requests to S3 gives the player a stable, status-checked URL with `206 Partial Content`, while a 302 to a presigned `attachment` URL keeps download bytes off the API.

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

**Decision:** A — plus `GET /videos/:slug/thumbnail` as a 302 to a presigned JPEG URL. `VideosController` uses `@SkipThrottle()`.

---

## TD-08: Video Status Lifecycle and Failure Handling

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** The status column drives which operations are allowed. Jobs are at-least-once; the worker can see a job twice or for a deleted row. Depends on TD-01.

**Options:**

### Option A: `draft → processing → ready | failed`, bounded retries, conditional updates
- `draft` when the upload starts; `processing` when the upload completes and the job is enqueued; `ready` or `failed` set by the worker. `attempts: 3` with exponential backoff (5000 ms base); after the last attempt the worker sets `failed` + `processing_error`. Every transition is `UPDATE … WHERE id = $1 AND status = <expected>`, so duplicates and races are no-ops.
- **Pros:** Idempotent worker; no stuck `processing` rows; DB reflects every outcome.
- **Cons:** Failure handling sits in the worker (last-attempt detection).

### Option B: Single attempt
- **Pros:** Simplest.
- **Cons:** A transient storage/network error permanently fails a valid video.

### Option C: Extra `uploading` status
- **Pros:** Distinguishes "created" from "bytes in flight".
- **Cons:** The API never sees part uploads (they go to storage), so it could not set it reliably.

**Recommendation:** **Option A** — `draft → processing → ready | failed` with 3 attempts, exponential backoff and conditional `UPDATE … WHERE status = <expected>` transitions keeps the worker idempotent under at-least-once delivery and never leaves a video stuck in `processing`.

**Libraries:** bullmq

**Decision:** A — enum `videos_status_enum` (`draft`, `processing`, `ready`, `failed`); job options `jobId = videoId`, `attempts: 3`, `backoff { type: 'exponential', delay: 5000 }`, `removeOnComplete: true`, `removeOnFail: 100`. A completion whose final object size differs from the declared size marks the video `failed` and removes the object.

---

## TD-09: Abandoned Upload Cleanup

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Raised by `phase-03-videos` validation (MD-1). With TD-02, a client can start a multipart upload and never complete it: uploaded parts keep occupying storage and the `draft` row stays. `docs/project-plan.md` § Pontos de Atenção flags storage growth/cost. Depends on TD-02 and TD-03.

**Options:**

### Option A: Storage-side expiry of stale multipart uploads; completion of an expired upload fails the video
- MinIO expires multipart uploads older than `MINIO_API_STALE_UPLOADS_EXPIRY` (default 24h, checked every `MINIO_API_STALE_UPLOADS_CLEANUP_INTERVAL`); on AWS S3 the equivalent is a bucket lifecycle rule `AbortIncompleteMultipartUpload`. If a client completes after expiry, S3 answers `NoSuchUpload` and the API marks the video `failed` (`processing_error: 'upload expired'`) and returns `INVALID_UPLOAD`.
- **Pros:** Zero scheduler code; storage reclaims the bytes, which is the actual cost; behavior identical in dev and production.
- **Cons:** `draft` rows of never-completed uploads stay in the table (no bytes attached) until a later phase manages drafts. MinIO does not support the `AbortIncompleteMultipartUpload` lifecycle rule (verified in `internal/bucket/lifecycle/rule.go`), so dev relies on the server-wide setting.

### Option B: Scheduled reaper job (BullMQ repeatable)
- A repeatable job finds `draft` rows older than a TTL, aborts their multipart upload and marks them `failed`.
- **Pros:** DB and storage converge; explicit TTL in app config.
- **Cons:** New scheduled job, config and tests for a case with no user-facing impact in this phase; overlaps the draft management owned by Phase 04 ("Fluxo de rascunho → publicação").

### Option C: No cleanup
- **Pros:** Nothing to build.
- **Cons:** Unbounded storage growth from abandoned parts on providers without automatic expiry.

**Recommendation:** **Option A** — storage-side expiry reclaims the bytes (the real cost) with configuration only, and handling `NoSuchUpload` on completion keeps the status lifecycle honest; draft-row housekeeping belongs with Phase 04's draft management.

**Libraries:** —

**Decision:** A — `minio` service sets `MINIO_API_STALE_UPLOADS_EXPIRY=24h` explicitly; `complete` on an expired upload → video `failed` + `INVALID_UPLOAD`. Production note (S3): bucket lifecycle `AbortIncompleteMultipartUpload` (DaysAfterInitiation 1).

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Processing Queue Technology | BullMQ + Redis | A (BullMQ 6 + Redis 7) |
| TD-02 | Backend | Large File Upload Strategy | S3 multipart with presigned parts | A (multipart, 64 MiB parts, 10 GiB limit) |
| TD-03 | Backend | Object Storage Usage and Local Image | Single bucket + two clients | A (bucket `streamtube`, Chainguard MinIO pinned by digest) |
| TD-04 | Backend | Video Worker Execution Model | Separate container, same codebase | A (`video-worker`, `src/worker.ts`) |
| TD-05 | Backend | Metadata Extraction and Thumbnail | ffprobe/ffmpeg via execFile on presigned URL | A |
| TD-06 | Backend | Unique Video URL | 11-char base64url slug + unique index | A |
| TD-07 | Backend | Streaming and Download Delivery | Range proxy for stream, 302 for download | A (+ thumbnail 302, `@SkipThrottle`) |
| TD-08 | Backend | Video Status Lifecycle and Failure Handling | draft → processing → ready/failed, 3 attempts | A |
| TD-09 | Backend | Abandoned Upload Cleanup | Storage-side stale multipart expiry | A (MinIO 24h expiry; expired completion → failed) |
