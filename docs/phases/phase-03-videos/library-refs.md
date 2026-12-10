---
libs:
  "bullmq":
    version: "^6.7.13"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-08T21:48:29-0300"
  "@nestjs/bullmq":
    version: "^11.0.5"
    context7_id: "/nestjs/bull"
    fetched_at: "2026-12-08T21:48:29-0300"
  "ioredis":
    version: "^5.11.1"
    context7_id: "/redis/ioredis"
    fetched_at: "2026-12-08T21:48:29-0300"
  "@aws-sdk/client-s3":
    version: "^3.1187.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-08T21:48:29-0300"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1187.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-08T21:48:29-0300"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-08T21:47:07-0300"
---

# Library References — phase-03-videos

Versions are the latest published on npm on 2026-12-08 (`npm view`), compatible with the installed NestJS 11 / Node 25. Non-npm runtime pieces fixed by TDs: Redis `redis:7-alpine` (TD-01); MinIO via `cgr.dev/chainguard/minio` and `cgr.dev/chainguard/minio-client` pinned by digest (TD-03, full digests in the decisions doc); ffmpeg/ffprobe from Debian apt in `Dockerfile.dev` (TD-05).

### bullmq

- **v6 dependency model:** `ioredis`, `redis`, `pg`, `bullmq-otel` are *optional peer dependencies* — not installed with `bullmq`. The Redis backend needs `ioredis` installed explicitly.
- **Connection:** `connection: { host, port }` is passed to the ioredis constructor (default `127.0.0.1:6379`). Workers (blocking connections) force `maxRetriesPerRequest: null`; do not override it.
- **Job options (TD-08):** `attempts` (total tries, default 1), `backoff: { type: 'exponential', delay }`, `jobId` (an id that already exists is *not* added again → dedup), `removeOnComplete`, `removeOnFail: number` (keep last N). Docs warning: a removed job no longer counts for `jobId` dedup.
- **Final-failure detection:** BullMQ retries only while `job.attemptsMade + 1 < job.opts.attempts` and the error is not `UnrecoverableError`; inside the processor the last attempt is `job.attemptsMade + 1 >= job.opts.attempts`.
- **Production:** Redis must run with `maxmemory-policy noeviction`.

### @nestjs/bullmq

- Pinned to `^11.0.5`, not the latest 12.x: 12.x is published as ESM-only (`"type": "module"`) and fails to load under this project's CommonJS build and ts-jest (found in SI-03.5). 11.0.5 is CommonJS with peers `bullmq ^3||^4||^5||^6`, `@nestjs/common|core ^10||^11`.
- Root: `BullModule.forRootAsync({ inject: [cfg.KEY], useFactory: (c) => ({ connection: { host: c.host, port: c.port } }) })`.
- Queue: `BullModule.registerQueue({ name })`; the producer injects `@InjectQueue(name) queue: Queue` and calls `queue.add(jobName, data, opts)`.
- Consumer: `@Processor(name)` on a class that `extends WorkerHost` and implements `process(job: Job, token?: string): Promise<any>`. Throwing fails the attempt (retried per job options). `this.worker` exists only after module init (use it in `onApplicationBootstrap`, never in the constructor).

### ioredis

- Used only as BullMQ's driver (no direct client code in this phase). Pinned to `^5.11.1`, not the latest 6.x: `typeorm@0.3.28` declares the optional peer `ioredis@^5.0.4`, so 6.x fails npm peer resolution (found while installing in SI-03.1). `^5.11.1` satisfies bullmq's peer range `>=5.0.0`.

### @aws-sdk/client-s3

- Client: `new S3Client({ endpoint, region, credentials, forcePathStyle: true })`. `forcePathStyle` is read only from client options (no env/shared-config selector), default `false` — required for MinIO.
- Multipart (TD-02): `CreateMultipartUploadCommand({ Bucket, Key, ContentType })` → `UploadId`; `UploadPartCommand({ Bucket, Key, UploadId, PartNumber })` (presigned, below); `CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts: [{ PartNumber, ETag }] } })` with parts **sorted ascending by PartNumber** (as `lib-storage`'s `Upload` does); `AbortMultipartUploadCommand`. S3 errors `InvalidPart` / `NoSuchUpload` are mapped to domain errors (TD-02, TD-09).
- Reads (TD-07): `HeadObjectCommand` → `ContentLength`, `ContentType`; `GetObjectCommand({ Range: 'bytes=s-e' })` → `Body` (Node `Readable`), `ContentRange`, `ContentLength`.
- Writes: `PutObjectCommand({ Body, ContentType })` for the thumbnail; `DeleteObjectCommand`.

### @aws-sdk/s3-request-presigner

- `getSignedUrl(client, command, { expiresIn })` — default `expiresIn` 900 s; works for any command (`UploadPartCommand`, `GetObjectCommand`).
- The presigner signs with `UNSIGNED-PAYLOAD` and always leaves `content-type` unsigned; part integrity is enforced by the ETag list at completion plus the final `HeadObject` size check (TD-02).
- `GetObjectCommand({ ResponseContentDisposition })` becomes the `response-content-disposition` query param, honored only on signed requests — used by the download URL (TD-07).
- The SigV4 signature covers the host: URLs handed to clients are signed by the client built on `S3_PUBLIC_ENDPOINT`; server-side calls and the worker's ffmpeg input use `S3_ENDPOINT` (TD-03).
