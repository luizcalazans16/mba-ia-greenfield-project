---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-11-03T22:37:23-0300"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-08T21:47:07-0300"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-11-03T22:37:23-0300"
  docs/phases/phase-01-configuracao-base/context.md: "2026-11-03T22:37:23-0300"
  docs/phases/phase-02-auth/context.md: "2026-11-03T22:37:23-0300"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-11-03T22:37:23-0300"
---

# phase-03-videos — Context

## Scope

**Phase name:** Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** _Not specified._

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:**

- `nestjs-project` — no specific note
- `next-frontend` — no specific note

**Deferred subprojects:** _None._

**Sequencing notes:** Depende de: Fase 01, Fase 02.

**Neighbors (for boundary detection only):**

- **Phase 02:** Cadastro, Login e Gerenciamento de Conta
- **Phase 04:** Gerenciamento de Vídeos e Canal

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Backend | Processing Queue Technology | decided | A | bullmq, @nestjs/bullmq, ioredis |
| phase-03-videos/TD-02 | phase | Backend | Large File Upload Strategy (up to 10GB) | decided | A | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-03 | phase | Backend | Object Storage Usage and Local Image | decided | A | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-04 | phase | Backend | Video Worker Execution Model | decided | A | @nestjs/bullmq |
| phase-03-videos/TD-05 | phase | Backend | Metadata Extraction and Thumbnail Generation | decided | A | ffmpeg (system package) |
| phase-03-videos/TD-06 | phase | Backend | Unique Video URL | decided | A | — |
| phase-03-videos/TD-07 | phase | Backend | Streaming and Download Delivery | decided | A | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-08 | phase | Backend | Video Status Lifecycle and Failure Handling | decided | A | bullmq |
| phase-03-videos/TD-09 | phase | Backend | Abandoned Upload Cleanup | decided | A | — |

_Source files:_

- phase-03-videos — docs/decisions/technical-decisions-phase-03-videos.md (scope_type: phase, related_phases: [3])

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-03 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-04 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02, phase-03-videos/TD-09 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-08 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-05, phase-03-videos/TD-08 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-05 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-06 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-07 |
| Download do vídeo pelo usuário | phase-03-videos/TD-07 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** **Option A (BullMQ + Redis)** — `@nestjs/bullmq` 12 supports the installed NestJS 11, and retries with exponential backoff plus `jobId` dedup cover the failure semantics of TD-08 without custom code; Redis is a single lightweight Compose service.
**Libraries:** bullmq, @nestjs/bullmq, ioredis

### phase-03-videos/TD-02

**Recommendation:** **Option A** — S3 multipart with presigned part URLs is the only option that keeps the API out of the data path and still supports 10GB and resume; the API only creates, signs and completes the multipart upload.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-03

**Recommendation:** **Option A** — one bucket with `videos/{id}/…` keys and two S3 clients (internal endpoint for server calls, public endpoint for presigning) is the simplest layout that satisfies both container-internal and host-side access.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-04

**Recommendation:** **Option A** — a separate `video-worker` container running a second Nest entrypoint (`createApplicationContext`) gives process isolation without duplicating entities, config, storage or queue code.
**Libraries:** @nestjs/bullmq

### phase-03-videos/TD-05

**Recommendation:** **Option A** — calling the ffprobe/ffmpeg binaries via `execFile` on a presigned internal URL needs no npm dependency (`fluent-ffmpeg` is deprecated on npm) and keeps disk use constant regardless of file size.
**Libraries:** ffmpeg (system package, Debian apt)

### phase-03-videos/TD-06

**Recommendation:** **Option A** — an 11-char base64url slug from `crypto.randomBytes(8)` with a unique index and retry on violation is short and collision-safe with stdlib only.
**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** **Option A** — proxying `Range` requests to S3 gives the player a stable, status-checked URL with `206 Partial Content`, while a 302 to a presigned `attachment` URL keeps download bytes off the API.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-08

**Recommendation:** **Option A** — `draft → processing → ready | failed` with 3 attempts, exponential backoff and conditional `UPDATE … WHERE status = <expected>` transitions keeps the worker idempotent under at-least-once delivery and never leaves a video stuck in `processing`.
**Libraries:** bullmq

### phase-03-videos/TD-09

**Recommendation:** **Option A** — storage-side expiry reclaims the bytes (the real cost) with configuration only, and handling `NoSuchUpload` on completion keeps the status lifecycle honest; draft-row housekeeping belongs with Phase 04's draft management.
**Libraries:** —

## Inherited Decisions Detail

_Backend-relevant inherited TDs only. `phase-02-auth-frontend/TD-01..07` (Next.js BFF/session/forms) were returned by phases-reader and omitted here: this phase has no `next-frontend/` work._

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem: the factory function can be imported as a plain function by `data-source.ts` while also serving as a DI injection token inside NestJS.
**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — First-class integration with `@nestjs/config` via `validationSchema`, requiring zero custom wiring. Handles string-to-number coercion natively.
**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (Namespaced/grouped with registerAs) — The project roadmap explicitly calls for auth, email, and storage in upcoming phases. Namespaced configs provide clear file boundaries per domain, typed injection via `ConfigType<typeof databaseConfig>`, and natural scalability.
**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** Option A (Shared registerAs factory) — `data-source.ts` imports the factory, calls `dotenv.config()`, then calls the factory. Zero duplication.
**Libraries:** `dotenv` (transitive via `@nestjs/config`)

### phase-02-auth/TD-02

**Recommendation:** Option A (@nestjs/passport). **Note:** Decision diverged — custom guards with `@nestjs/jwt` only (global `JwtAuthGuard`, `@Public()` opt-out).
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — class-validator is the documented NestJS approach, and the project already uses decorators extensively.
**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — machine-readable error codes in a `{ statusCode, error, message }` format; the custom filter cost is low.
**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Option A (@nestjs/throttler) — native guard integration with `@SkipThrottle()` for exemptions; in-memory storage is sufficient for a single instance.
**Libraries:** `@nestjs/throttler@^6.x`

### openapi-docs-nestjs/TD-01

**Recommendation:** Option A (`@nestjs/swagger`) — preserves `class-validator` (phase-02-auth/TD-06); the CLI plugin with `classValidatorShim: true` infers schemas from existing decorators.
**Libraries:** @nestjs/swagger

### openapi-docs-nestjs/TD-02

**Recommendation:** Option C (Ambos) — Swagger UI at runtime plus a committed `openapi.json` exported by an npm script, as a foundation for future FE codegen.
**Libraries:** —

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 02)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, validationOptions: { allowUnknown: true, abortEarly: false } })`. _(from phase 02)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; the same factory is importable as a plain function for non-DI contexts (e.g., TypeORM CLI). _(from phase 02)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports `databaseConfig` and calls it as a plain function. _(from phase 02)_
- Database connection parameters (host, port, etc.) are sourced from a single `databaseConfig` factory — never duplicated between `AppModule` and `data-source.ts`. _(from phase 02)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory` returning options including `autoLoadEntities: true`, `synchronize: false`. _(from phase 02)_

## Inherited Deferred Capabilities

| Capability | Status | Origin phase | Rationale |
|-----------|--------|--------------|-----------|
| Telas de frontend | deferred | phase-01-configuracao-base | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| Telas de cadastro, login, confirmação de conta e recuperação de senha | deferred | phase-02-auth | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| Confirmação de conta via e-mail com link de ativação | deferred | phase-02-auth-frontend | UI landing screen de-scoped; BE side unchanged in `phase-02-auth`. |
| Logout | deferred | phase-02-auth-frontend | logout button lives inside authenticated chrome (typically Phase 04). |
| Recuperação de senha (destination screen / set-new-password) | deferred | phase-02-auth-frontend | reset-password destination screen absent from Figma. |

## Non-UI / Deferred Capabilities

| Capability | Status | Rationale | TD refs |
|-----------|--------|-----------|---------|

## Testing Requirements

### nestjs-project

| Artifact type | Required layers |
|---------------|-----------------|
| Entity (`*.entity.ts`) | Integration: constraints, defaults, `select: false` |
| Service with branching + DB | Unit: branch logic (mock repo) + Integration: DB contract |
| Service with DB only (no branching) | Integration: DB contract |
| Service with configured lib (JWT, cache) | Unit: real lib with test config |
| Service with side-effect dep (email, storage) | Integration: real capture service (Mailpit) or local adapter |
| Module with configured imports | Unit: compilation test |
| Controller | E2E only — do NOT write unit tests |
| DTO | E2E: one validation wiring test per endpoint |
| Guard (delegates to service for business logic) | E2E + Unit if complex internal logic |
| Exception Filter | Unit + E2E |

_Source: `testing-guide-nestjs-project` § 3 Feature Implementation Checklist. External systems introduced here (MinIO, Redis/BullMQ, ffmpeg) are exercised for real via the Compose stack per `references/external-systems.md`._
