# StreamTube Fase 03 — Upload e Processamento de Vídeos — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Atenção — os skills do projeto não podem ser chamados pelo agente.** Todos os `.claude/skills/*` do repositório (`research`, `plan-*`, `implement`) têm `disable-model-invocation: true`. Cada passo "Rodar `/xxx`" abaixo é um slash command que **o humano digita** no Claude Code dentro do fork. O agente revisa a saída contra este plano e aponta divergências antes do próximo estágio. Este plano **não substitui** o workflow do projeto: ele serve de checklist de revisão para cada artefato e fixa as decisões e contratos que o workflow deve produzir.

**Goal:** Entregar a Fase 03 completa (storage S3/MinIO, fila, worker FFmpeg, upload multipart de até 10GB direto ao storage, processamento automático, thumbnail, URL única, streaming via Range e download), passando por todo o workflow research → plan-context → plan-validate ⇄ plan-resolve → plan-build → implement, com os artefatos em `docs/`.

**Architecture:** O cliente abre um upload (`POST /videos`): a API cria o vídeo como `draft` e um multipart upload no MinIO. O cliente envia as partes **direto ao MinIO** por URLs pré-assinadas, e a API só assina e finaliza. Ao completar, a API muda o status para `processing` e publica um job BullMQ no Redis. Um container `video-worker` separado (mesmo código NestJS, entrypoint `src/worker.ts`) consome o job, roda `ffprobe`/`ffmpeg` sobre uma URL pré-assinada interna (leitura por Range, sem baixar os 10GB), grava o thumbnail no MinIO e muda o status para `ready` ou `failed`. A leitura é pública por `slug`: streaming 206 pela API (proxy de Range do S3) e download por redirect 302 para uma URL pré-assinada com `Content-Disposition: attachment`.

**Tech Stack:** NestJS 11, TypeORM 0.3 + PostgreSQL 17, `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (v3), MinIO (tag fixa), `bullmq` + `@nestjs/bullmq` + Redis 7, FFmpeg/ffprobe (apt, via `child_process.execFile`), Jest + supertest.

**Spec:** enunciado do desafio (o arquivo `e127b5ff-attachment.txt` que você anexou) + `docs/project-plan.md` § Fase 03. Os executores leem os dois.

## Global Constraints

- Nomes dos artefatos (literais do enunciado): `docs/decisions/technical-decisions-phase-03-videos.md`; pasta `docs/phases/phase-03-videos/` com `context.md`, `validation.md`, `library-refs.md`, `phase-03-videos.md`, `progress.md`.
- **Armadilha do slug:** `plan-pipeline` monta a pasta como `docs/phases/phase-NN-{slug}/`. Com o slug `phase-03-videos` isso daria `phase-03-phase-03-videos/`. Siga o precedente da Fase 02 (`technical-decisions-phase-02-auth.md` → `docs/phases/phase-02-auth/`): se algum estágio propuser a pasta duplicada, recuse e use `docs/phases/phase-03-videos/`.
- Frontmatter do doc de decisões: `scope_type: phase`, `related_phases: [3]`.
- `validation.md` precisa terminar com `status: clean` e `issue_count: 0` antes do `/plan-build`.
- SIs numerados `SI-03.N`. Technical Specifications com Data Model, API Contracts, Authorization Matrix, Error Catalog e Events/Messages, mais Dependency Map e Deliverables.
- Git Flow: o trabalho fica em `feature/phase-03-videos`, criado a partir de `dev`. Nunca commitar na `main`. Commits curtos que explicam o porquê. O `/implement` não faz git; os commits são passos deste plano.
- Todo `npm`/`npx`/teste roda **dentro** do container: `docker compose exec nestjs-api …` (no diretório `nestjs-project/`).
- Hosts dos serviços = nome do serviço no Compose (`db`, `redis`, `minio`). A única exceção é `S3_PUBLIC_ENDPOINT`, a URL que o navegador do host usa para assinar.
- Antes de codar com qualquer lib nova, consultar a doc via context7 e fixar a versão em `library-refs.md`.
- Limite de upload: `10737418240` bytes (10 GiB), inclusivo.
- Sufixos de teste: `*.spec.ts` (unit, sem I/O), `*.integration-spec.ts` (DB/MinIO/Redis/ffmpeg reais), `*.e2e-spec.ts` em `nestjs-project/test/`. Integração e e2e sempre com `--runInBand`.
- Exceções de domínio estendem `DomainException` em `src/common/exceptions/domain.exception.ts`. Services nunca lançam HttpException. Controllers são finos.
- Migrations geradas pela CLI (`npm run migration:generate`), nunca editadas depois de rodar, e sem `synchronize` fora dos data sources de teste.
- Escopo backend apenas. Não mexer em `next-frontend/`.

## Review Focus

1. **Rate limit global vs. streaming.** O `ThrottlerGuard` é `APP_GUARD` (10 req/min, `auth.module.ts`) e vale para *todas* as rotas. Um player faz dezenas de requisições Range, e um upload de 10GB faz várias chamadas de presign. O `VideosController` precisa de `@SkipThrottle()`. Teste: 15 requisições Range seguidas em `/stream` retornam todas 206 (SI-03.8).
2. **Host da URL pré-assinada.** A assinatura SigV4 inclui o host. Assinada com `minio:9000`, a URL não abre no navegador. Assinada com `localhost:9000`, os testes dentro do container não a alcançam. O presign usa um client S3 próprio com `S3_PUBLIC_ENDPOINT`, e o setup de teste faz `S3_PUBLIC_ENDPOINT = S3_ENDPOINT`. Teste: um PUT na URL devolvida retorna 200 com `ETag` (SI-03.2 e SI-03.5).
3. **`bigint`/`numeric` voltam como string no `pg`.** `size_bytes` e `duration_seconds` precisam de transformer para `number` (10 GiB cabe em `Number.MAX_SAFE_INTEGER`). Teste: o entity integration lê `size_bytes === 10737418240` com `typeof === 'number'` (SI-03.3).
4. **Worker x linhas apagadas/duplicadas.** Os testes rodam `cleanAllTables` enquanto o `video-worker` real consome jobs, e o mesmo job pode chegar duas vezes. Se o vídeo não existir ou não estiver `processing`, o processor registra em log e retorna **sem lançar** (nada de retry infinito, nada de sobrescrever `ready`). Teste: `process()` com id inexistente resolve sem erro, e com vídeo `ready` não muda nada (SI-03.7).
5. **Arquivo que não é vídeo / partes incompletas.** Bytes aleatórios precisam terminar em `failed` com `processing_error` preenchido depois das tentativas, nunca preso em `processing`. Um `complete` com lista de partes ≠ `1..part_count` retorna 400 `INVALID_UPLOAD` sem chamar o S3. Testes: e2e de falha (SI-03.7) e unit do `complete` (SI-03.5).

---

## Decisões-alvo para a etapa de research

O `/research` é interativo: ele apresenta opções e você decide. Leve estas recomendações como sua posição inicial. Cada TD precisa de pelo menos 2 opções com trade-offs, `Capability:` apontando para o bullet da Fase 03 e `**Decision:**` preenchido.

| TD | Tema | Recomendação | Alternativas a registrar |
|----|------|--------------|--------------------------|
| TD-01 | Tecnologia de fila (decisão central) | **BullMQ + Redis 7** (`@nestjs/bullmq`): integração oficial com Nest, retries e backoff nativos, `jobId` para deduplicar, Redis leve no Compose | RabbitMQ (`amqplib`/`@golevelup`), pg-boss (Postgres já existente, sem infra nova), SQS/ElasticMQ |
| TD-02 | Estratégia de upload de 10GB | **S3 Multipart com URLs pré-assinadas por parte** (cliente → MinIO). Parte fixa de 64 MiB (`ceil(10GiB/64MiB)=160` partes, abaixo do limite de 10.000 e acima do mínimo de 5 MiB) | PUT pré-assinado único (o limite de 5GB do S3 inviabiliza), tus/resumable pela API, stream pela API (reprova automática, registrar como descartada) |
| TD-03 | Organização do storage | Um bucket `streamtube`, chaves `videos/{videoId}/original` e `videos/{videoId}/thumbnail.jpg`. Bucket criado por um serviço `minio-init` (`minio/mc`). Dois clients S3: interno (`S3_ENDPOINT`) e de presign (`S3_PUBLIC_ENDPOINT`). `forcePathStyle: true` | Buckets separados para vídeo e thumbnail; criação do bucket no boot da API |
| TD-04 | Execução do worker | **Container `video-worker` separado**, mesmo código e imagem (`Dockerfile.dev` + `ffmpeg`), entrypoint `src/worker.ts` com `NestFactory.createApplicationContext(WorkerModule)` | Pacote/serviço separado; processor dentro do processo da API |
| TD-05 | Extração de metadados e thumbnail | `ffprobe -print_format json -show_format -show_streams` e `ffmpeg -ss <10% da duração> -i <url> -frames:v 1 -vf scale=640:-2`, via `execFile` com args em array. Entrada = URL pré-assinada **interna** (leitura por Range, sem baixar o arquivo) | `fluent-ffmpeg` (arquivado/deprecado; conferir no research); baixar o arquivo para disco temporário |
| TD-06 | URL única | Coluna `slug` com 11 caracteres base64url de `crypto.randomBytes(8)`, índice único e retry em `23505`. O PK continua `uuid` | Expor o UUID; nanoid; hashids |
| TD-07 | Streaming e download | **Stream:** `GET /videos/:slug/stream` repassa `Range` para o `GetObject` do S3 e devolve 206/200/416. **Download:** `GET /videos/:slug/download` → 302 para URL pré-assinada com `ResponseContentDisposition=attachment` | Redirect 302 também no stream; HLS/DASH (exige transcodificação, fora do escopo) |
| TD-08 | Ciclo de status e falhas | `draft` (upload iniciado) → `processing` (upload completo + job publicado) → `ready` \| `failed`. `attempts: 3`, backoff exponencial de 5000 ms. Na última tentativa, `failed` + `processing_error`. Transições com `UPDATE … WHERE status = <esperado>` | Uma tentativa só; estado `uploading` separado |

Coisas para o research verificar (registrar em Notes do TD):
- **Distribuição da imagem MinIO.** Desde 2025 a MinIO mudou a distribuição da edição community. Confirme qual tag de `minio/minio` e `minio/mc` ainda é publicada e **fixe a tag** (nada de `latest`). Se não houver imagem viável, registre a alternativa compatível com S3 como opção.
- O Redis do BullMQ precisa de `maxmemory-policy noeviction`.
- CORS do MinIO expondo `ETag`, necessário para o navegador ler o ETag de cada parte (o frontend está fora do escopo, mas o contrato depende disso).

---

## Especificação de referência (para revisar a saída do `/plan-build`)

O `/plan-build` gera as Technical Specifications a partir dos TDs. No pause da Phase A, compare com o que está abaixo. Se divergir, corrija a decisão via `/plan-resolve`, nunca editando o plano à mão.

### Data Model — `videos`

| Coluna | Tipo | Regras |
|--------|------|--------|
| `id` | uuid PK | gerado no service (`crypto.randomUUID()`) antes do insert, porque a chave de storage depende dele |
| `channel_id` | uuid FK → `channels(id)` ON DELETE CASCADE | indexada; `@ManyToOne(() => Channel)` |
| `slug` | varchar(11) | UNIQUE, `^[A-Za-z0-9_-]{11}$` |
| `title` | varchar(100) | not null |
| `status` | enum `videos_status_enum` (`draft`,`processing`,`ready`,`failed`) | default `draft` |
| `original_filename` | varchar(255) | not null |
| `content_type` | varchar(100) | not null |
| `size_bytes` | bigint | transformer → number |
| `part_size_bytes` | integer | parte usada neste upload |
| `part_count` | integer | `ceil(size_bytes / part_size_bytes)` |
| `storage_key` | varchar(255) | `videos/{id}/original` |
| `upload_id` | varchar(1024) null | id do multipart; vira `null` no `complete` |
| `thumbnail_key` | varchar(255) null | `videos/{id}/thumbnail.jpg` quando `ready` |
| `duration_seconds` | numeric(10,3) null | transformer → number |
| `metadata` | jsonb null | `{ width, height, video_codec, audio_codec, format_name, bit_rate, frame_rate }` |
| `processing_error` | text null | ≤ 1000 chars |
| `processed_at` | timestamptz null | |
| `created_at` / `updated_at` | timestamptz | `CreateDateColumn` / `UpdateDateColumn` |

### API Contracts

| Método e rota | Body / headers | Sucesso |
|---------------|----------------|---------|
| `POST /videos` | `{ title (1..100), filename (1..255), size_bytes (int 1..10737418240), content_type ∈ {video/mp4, video/webm, video/quicktime, video/x-matroska} }` | 201 `{ id, slug, status:'draft', upload_id, part_size_bytes, part_count }` |
| `POST /videos/:id/upload/parts` | `{ part_numbers: int[] }` (1..100 itens, cada um 1..part_count) | 200 `{ parts: [{ part_number, url }] }`, expiração `S3_PRESIGN_EXPIRATION_SECONDS` |
| `POST /videos/:id/upload/complete` | `{ parts: [{ part_number, etag }] }` cobrindo exatamente 1..part_count | 200 `{ id, slug, status:'processing' }` |
| `GET /videos/:slug` | — | 200 `{ id, slug, title, status, size_bytes, content_type, duration_seconds, metadata, created_at, processed_at }` |
| `GET /videos/:slug/stream` | `Range: bytes=…` opcional | 206 + `Content-Range`, ou 200 sem Range; sempre `Accept-Ranges: bytes`, `Content-Type`, `Content-Length` |
| `GET /videos/:slug/download` | — | 302 `Location` = URL pré-assinada com `response-content-disposition=attachment` |
| `GET /videos/:slug/thumbnail` | — | 302 `Location` = URL pré-assinada do JPEG |

### Authorization Matrix

| Endpoint | Público | Autenticado | Regra |
|----------|---------|-------------|-------|
| POST /videos | | ✓ | O vídeo pertence ao canal de `jwt.sub` |
| POST /videos/:id/upload/parts | | ✓ dono | `channel.user_id === jwt.sub`, senão 403 |
| POST /videos/:id/upload/complete | | ✓ dono | idem |
| GET /videos/:slug, /stream, /download, /thumbnail | ✓ (`@Public()`) | | stream/download/thumbnail exigem `ready`. Visibilidade/publicação fica para a Fase 04 |

### Error Catalog (novos; formato `{ statusCode, error, message }` já existente)

| Code | HTTP | Gatilho |
|------|------|---------|
| `VIDEO_NOT_FOUND` | 404 | id/slug inexistente |
| `CHANNEL_NOT_FOUND` | 404 | `POST /videos` de usuário sem canal (não deveria ocorrer; canal é 1:1 desde o cadastro) |
| `VIDEO_NOT_OWNED` | 403 | parts/complete em vídeo de outro canal |
| `INVALID_VIDEO_STATUS` | 409 | parts/complete com status ≠ `draft` (inclui o segundo `complete`) |
| `INVALID_UPLOAD` | 400 | `part_numbers` fora de 1..part_count, partes do complete ≠ 1..part_count, ETag rejeitado pelo S3 (`InvalidPart`) ou tamanho final ≠ `size_bytes` |
| `VIDEO_NOT_READY` | 409 | stream/download/thumbnail com status ≠ `ready` |
| `RANGE_NOT_SATISFIABLE` | 416 | `Range` com início ≥ tamanho |
| `VALIDATION_ERROR` | 400 | DTO inválido (tamanho > 10 GiB, content_type fora da lista), já existente |

### Events/Messages — `video-processing` / `process-video`

- **Payload:** `{ "videoId": "uuid" }`
- **Producer:** `VideoProcessingProducer.enqueue(videoId)`, chamado por `VideosService.completeUpload` depois da transição `draft → processing`.
- **Consumer:** `VideoProcessor` (`@Processor('video-processing')`, `extends WorkerHost`) no container `video-worker`.
- **Opções:** `jobId: videoId`, `attempts: 3`, `backoff: { type: 'exponential', delay: 5000 }`, `removeOnComplete: true`, `removeOnFail: 100`.
- **Semântica:** at-least-once. O consumer é idempotente (só age se o status for `processing`).

---

## Mapa de arquivos (alvo do plano gerado)

```
nestjs-project/
├── compose.yaml                       # + minio, minio-init, redis, video-worker
├── Dockerfile.dev                     # + ffmpeg
├── nest-cli.worker.json               # entryFile "worker", tsConfigPath tsconfig.worker.json
├── tsconfig.worker.json               # extends tsconfig.build.json, outDir ./dist-worker
├── .env.example                       # + S3_*, REDIS_*, VIDEO_*
├── src/
│   ├── worker.ts                      # bootstrap do WorkerModule (application context)
│   ├── config/{storage,queue,video}.config.ts, env.validation.ts
│   ├── common/database/pg-errors.ts   # isPgUniqueViolationOnColumn (para videos)
│   ├── common/exceptions/domain.exception.ts   # + exceptions de vídeo
│   ├── database/typeorm-options.ts    # buildTypeOrmOptions(), compartilhado por App e Worker
│   ├── database/migrations/<ts>-CreateVideos.ts
│   ├── storage/{storage.module,storage.service}.ts
│   ├── queue/{queue.module,queue.constants}.ts
│   ├── channels/channels.service.ts   # + findByUserId
│   ├── videos/
│   │   ├── entities/video.entity.ts, video-status.enum.ts
│   │   ├── dto/{initiate-upload,presign-parts,complete-upload}.dto.ts
│   │   ├── videos.module.ts, videos.controller.ts
│   │   ├── videos.service.ts          # ciclo de upload + leitura de metadados
│   │   ├── video-playback.service.ts  # stream / download / thumbnail
│   │   ├── video-processing.producer.ts
│   │   ├── video-slug.util.ts, range.util.ts, content-disposition.util.ts
│   ├── video-worker/
│   │   ├── worker.module.ts, video.processor.ts
│   │   ├── video-processing.service.ts, ffmpeg.service.ts
│   └── test/
│       ├── create-test-data-source.ts # cleanAllTables: + DELETE FROM "videos" (primeiro)
│       ├── setup-test-env.ts          # S3_PUBLIC_ENDPOINT=S3_ENDPOINT; VIDEO_UPLOAD_PART_SIZE_BYTES=5242880
│       └── video-fixture.ts           # createSampleVideo(seconds) via ffmpeg testsrc em tmpdir
└── test/videos.e2e-spec.ts
```

---

### Task 0: Setup do fork, MCP e baseline verde

**Files:**
- Modify: `.mcp.json`

- [ ] **Step 1: Fork e clone.** Faça o fork público de `devfullcycle/mba-ia-greenfield-project` e clone.
- [ ] **Step 2: Crie `dev` a partir da `main`.** O fork foi criado só com a `main` (não existe `origin/dev`). Crie a `dev` a partir dela (é o mesmo que o fast-forward do `dev` do repo base, que é ancestral da `main`):
  ```bash
  git checkout -b dev main && git push -u origin dev
  git checkout -b feature/phase-03-videos
  ```
  Esperado: `git log -1 --oneline dev` = `8459b2f`.
- [ ] **Step 3: Adicione context7 ao `.mcp.json`.** Ele não está lá: o arquivo só traz `postgres`. Adicione `"context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] }`, reinicie o Claude Code e confirme com `/mcp` que `context7` aparece conectado.
- [ ] **Step 4: Baseline.**
  ```bash
  cd nestjs-project && cp .env.example .env && docker compose up -d
  docker compose exec nestjs-api npm install
  docker compose exec nestjs-api npm run migration:run
  docker compose exec nestjs-api npm test -- --runInBand && docker compose exec nestjs-api npm run test:e2e
  ```
  Esperado: tudo verde. Se falhar, pare e use superpowers:systematic-debugging antes de seguir.
- [ ] **Step 5: Commit.** `git commit -am "chore: enable context7 MCP for library doc lookups"`

### Task 1: Research → `technical-decisions-phase-03-videos.md`

**Files:** Create: `docs/decisions/technical-decisions-phase-03-videos.md` (gerado pelo skill)

- [ ] **Step 1: Humano roda** `/research phase 03`. Se o skill propuser outro slug, responda `phase-03-videos`. Responda às decisões usando a tabela "Decisões-alvo".
- [ ] **Step 2: Revisão.** Confira: frontmatter `scope_type: phase`, `related_phases: [3]`, `status: decided`; TD-01..TD-08 presentes, cada um com ≥2 opções, trade-offs, `Capability:` citando um bullet da Fase 03, `**Decision:**` preenchido e nenhum `_[pending]_` em decisão central; Notes com a tag MinIO fixada; o "stream pela API" registrado como descartado. Se faltar profundidade, peça ao skill para aprofundar o TD específico.
- [ ] **Step 3: Commit.** `git add docs/decisions && git commit -m "docs: research phase 03 video decisions (queue, upload, streaming)"`

### Task 2: plan-context → `context.md`

- [ ] **Step 1: Humano roda** `/plan-context phase-03-videos` (o argumento slug evita ambiguidade).
- [ ] **Step 2: Verifique a pasta:** `ls docs/phases/` mostra `phase-03-videos/` e **não** `phase-03-phase-03-videos/`. Se a pasta duplicada aparecer, mova o conteúdo para `phase-03-videos/` e ajuste o `name:` do frontmatter para `phase-03-videos`.
- [ ] **Step 3: Revisão.** `## Decisions Detail` traz os 8 TDs com Recommendation e Decision. `## Inherited Decisions` inclui da Fase 02 o formato de erro, o guard JWT global, `@Public()`, o Throttler global (anote que ele vai afetar o streaming) e o canal 1:1. O Capability Coverage cobre os 9 bullets da Fase 03.
- [ ] **Step 4: Commit.** `git add docs/phases/phase-03-videos/context.md && git commit -m "docs: consolidate phase 03 planning context"`

### Task 3: validate ⇄ resolve até `clean` + `library-refs.md`

- [ ] **Step 1: Humano roda** `/plan-validate phase-03-videos`.
- [ ] **Step 2: Se `status: dirty`, humano roda** `/plan-resolve phase-03-videos` e responde às perguntas usando este plano (Review Focus e Especificação de referência). Se o resolve abortar com MD-N ("rode /research"), volte à Task 1 para o TD faltante. Depois disso, `/plan-validate` de novo. Repita até ficar clean.
- [ ] **Step 3: Verifique** `validation.md`: `status: clean`, `issue_count: 0`, issues resolvidas no histórico. Em `library-refs.md`: `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `bullmq`, `@nestjs/bullmq`, cada uma com versão fixada e a doc do context7 resumida (presign de `UploadPartCommand`, `Upload`/`CompleteMultipartUpload`, `GetObject` com `Range`, `BullModule.forRootAsync`, `WorkerHost`). Se a versão da doc não bater com a instalada, a divergência tem de estar sinalizada.
- [ ] **Step 4: Commit.** `git add docs && git commit -m "docs: validate and resolve phase 03 plan, pin video libraries"`

### Task 4: plan-build → `phase-03-videos.md`

- [ ] **Step 1: Humano roda** `/plan-build phase-03-videos`. No pause da Phase A, compare as Technical Specifications com a "Especificação de referência". Pontos obrigatórios: `size_bytes` com limite 10737418240, `@SkipThrottle`, os dois endpoints S3, `jobId = videoId`, consumer idempotente.
- [ ] **Step 2: Phase B.** Os SIs gerados devem cobrir o recorte abaixo (a numeração pode variar, a cobertura não). Cada SI precisa de uma tabela **Tests** com as camadas indicadas.

  | SI | Conteúdo | Testes |
  |----|----------|--------|
  | SI-03.1 | Infra: deps, configs, env, Compose, ffmpeg, build do worker | integration (env) |
  | SI-03.2 | StorageModule/StorageService | integration (MinIO) |
  | SI-03.3 | Entidade Video + migration + slug util | unit + integration |
  | SI-03.4 | `POST /videos` (draft + multipart) | unit + integration + e2e |
  | SI-03.5 | presign de partes + complete + enqueue | unit + e2e |
  | SI-03.6 | FfmpegService (probe, thumbnail) | integration (ffmpeg real) |
  | SI-03.7 | Worker: processor, processing service, container | unit + integration + e2e pipeline |
  | SI-03.8 | GET metadados, stream (Range), download, thumbnail | unit + e2e |
  | SI-03.9 | Docs: CLAUDE.md, diagrama, README, openapi.json | — |

- [ ] **Step 3: Verifique** Dependency Map (03.1 → 03.2, 03.3 → 03.4 → 03.5 → 03.7; 03.6 → 03.7; 03.7 → 03.8 → 03.9) e os Deliverables, que precisam incluir os quatro do plano original e os itens de DoD.
- [ ] **Step 4: Commit.** `git add docs/phases/phase-03-videos && git commit -m "docs: build phase 03 executable plan"`
- [ ] **Step 5 (opcional):** `/plan-test-specs phase-03-videos`. Para fase só de backend, o skill tende a não gerar nada; não force.

---

> **Tasks 5–13: implementação.** Humano roda `/implement phase-03-videos` (pausa a cada SI com "Seguir para SI-03.X?"). Antes de cada SI, confira que a tabela Tests do SI contém pelo menos os testes listados aqui, e acrescente via `/plan-resolve` se faltar. Depois de cada SI verde (testes do SI + `npx tsc --noEmit` + `npm run lint`), commite. Todos os comandos rodam em `nestjs-project/` com `docker compose exec nestjs-api` na frente.

### Task 5: SI-03.1 — Infraestrutura, dependências e configuração

**Files:**
- Modify: `compose.yaml`, `Dockerfile.dev`, `.env.example`, `.env`, `package.json`, `src/config/env.validation.ts`, `.gitignore`, `eslint.config.mjs` (ignorar `dist-worker`)
- Create: `src/config/storage.config.ts`, `src/config/queue.config.ts`, `src/config/video.config.ts`, `nest-cli.worker.json`, `tsconfig.worker.json`, `src/test/setup-test-env.ts`
- Test: `src/config/env.validation.integration-spec.ts` (estender)

**Interfaces:**
- Produces: `storageConfig` (`registerAs('storage')` → `{ endpoint, publicEndpoint, region, accessKey, secretKey, bucket, presignExpirationSeconds }`), `queueConfig` (`'queue'` → `{ host, port }`), `videoConfig` (`'video'` → `{ maxSizeBytes, uploadPartSizeBytes, processingAttempts, processingBackoffMs }`).
- Env e defaults: `S3_ENDPOINT=http://minio:9000`, `S3_PUBLIC_ENDPOINT=http://localhost:9000`, `S3_REGION=us-east-1`, `S3_ACCESS_KEY=streamtube`, `S3_SECRET_KEY=streamtube123`, `S3_BUCKET=streamtube`, `S3_PRESIGN_EXPIRATION_SECONDS=3600`, `REDIS_HOST=redis`, `REDIS_PORT=6379`, `VIDEO_MAX_SIZE_BYTES=10737418240`, `VIDEO_UPLOAD_PART_SIZE_BYTES=67108864` (Joi `min(5242880)`), `VIDEO_PROCESSING_ATTEMPTS=3`, `VIDEO_PROCESSING_BACKOFF_MS=5000`.

- [ ] **Step 1: Teste falhando.** No `env.validation.integration-spec.ts`: `it('rejects VIDEO_UPLOAD_PART_SIZE_BYTES below 5 MiB')` espera erro de validação com `4194304`; `it('applies video defaults')` espera `VIDEO_MAX_SIZE_BYTES === 10737418240` e `S3_BUCKET === 'streamtube'`.
- [ ] **Step 2:** Rode `npm test -- --runInBand src/config/env.validation.integration-spec.ts`. Esperado: FAIL.
- [ ] **Step 3: Implementação.**
  - Deps: `npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner bullmq @nestjs/bullmq` nas versões do `library-refs.md`.
  - `Dockerfile.dev`: `apt install -y procps curl ffmpeg`.
  - `compose.yaml`:
    - `minio` (tag fixada no TD-03): `server /data --console-address ":9001"`, portas 9000/9001, root user/password = `S3_ACCESS_KEY`/`S3_SECRET_KEY`, healthcheck.
    - `minio-init` (`minio/mc`): `mc alias set` + `mc mb --ignore-existing local/streamtube`.
    - `redis:7-alpine`: `--maxmemory-policy noeviction`, healthcheck `redis-cli ping`.
    - `video-worker`: mesmo build/volume da API, `command: npm run start:worker:dev`, `restart: unless-stopped`, `depends_on` com db/redis healthy e `minio-init: service_completed_successfully`.
    - `nestjs-api`: ganha `depends_on` em redis e minio-init.
  - Scripts: `"start:worker:dev": "nest start --watch --config nest-cli.worker.json"` e `"start:worker": "node dist-worker/worker"`. O `outDir` separado (`dist-worker`) é obrigatório: API e worker compilam no mesmo volume, e com `deleteOutDir: true` um apagaria o `dist/` do outro.
  - `src/worker.ts` mínimo (createApplicationContext de um `WorkerModule` vazio que importa só `ConfigModule`) para o container subir. A lógica completa vem no SI-03.7.
  - `setup-test-env.ts`: `process.env.S3_PUBLIC_ENDPOINT = process.env.S3_ENDPOINT; process.env.VIDEO_UPLOAD_PART_SIZE_BYTES = '5242880';`. Adicione em `jest.setupFiles` (depois de `dotenv/config`) e no `test/jest-e2e.json` (`<rootDir>/../src/test/setup-test-env.ts`).
- [ ] **Step 4: Verificação.** `docker compose up -d --build` → `docker compose ps` com todos `running`/healthy (o `minio-init` com `exited (0)`). `docker compose logs video-worker` sem erro. `docker compose exec nestjs-api ffprobe -version` retorna 0. O teste do Step 2 passa.
- [ ] **Step 5: Commit.** `git commit -m "feat(infra): add MinIO, Redis and video-worker services for phase 03"`

### Task 6: SI-03.2 — StorageModule

**Files:** Create `src/storage/storage.module.ts`, `src/storage/storage.service.ts`. Test `src/storage/storage.service.integration-spec.ts`.

**Interfaces (Produces), `StorageService`:**
- `createMultipartUpload(key: string, contentType: string): Promise<string>` (uploadId)
- `presignUploadPart(key: string, uploadId: string, partNumber: number): Promise<string>`, usando o client **público**
- `completeMultipartUpload(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void>`
- `abortMultipartUpload(key: string, uploadId: string): Promise<void>`
- `headObject(key: string): Promise<{ contentLength: number; contentType?: string }>`
- `getObjectStream(key: string, range?: { start: number; end: number }): Promise<Readable>`
- `putObject(key: string, body: Buffer | Readable, contentType: string): Promise<void>`
- `presignGetObject(key: string, opts?: { contentDisposition?: string; internal?: boolean }): Promise<string>`. `internal: true` assina com `S3_ENDPOINT` (é a URL que o worker usa)
- `deleteObject(key: string): Promise<void>`

Tradução de erros: `InvalidPart`/`NoSuchUpload` viram `InvalidUploadException` (adicionar em `domain.exception.ts` agora, junto com o código `INVALID_UPLOAD`). Os demais erros propagam.

- [ ] **Step 1: Testes falhando** (chaves sob `test/{randomUUID}/…`, apagadas no `afterAll`):
  - `multipart round-trip`: create → presign de 2 partes → `fetch(url, { method: 'PUT', body })` com a parte 1 de 5 MiB e a parte 2 de 10 bytes; espera status 200 e header `etag` → complete → `headObject().contentLength === 5242890`.
  - `getObjectStream with range returns exact bytes`: `{start:0,end:9}` devolve um buffer igual aos 10 primeiros bytes.
  - `complete with wrong etag throws InvalidUploadException`.
  - `presignGetObject sets response-content-disposition`: a URL contém `response-content-disposition=attachment`.
- [ ] **Step 2:** `npm test -- --runInBand src/storage` → FAIL.
- [ ] **Step 3:** Implemente com `S3Client` × 2 (`forcePathStyle: true`) e `getSignedUrl`, seguindo o `library-refs.md`.
- [ ] **Step 4:** O mesmo comando → PASS; `npx tsc --noEmit` e `npm run lint` limpos.
- [ ] **Step 5: Commit.** `git commit -m "feat(storage): S3-compatible storage service with multipart presign"`

### Task 7: SI-03.3 — Entidade Video, migration e slug

**Files:** Create `src/videos/entities/video.entity.ts`, `src/videos/video-status.enum.ts`, `src/videos/video-slug.util.ts`, `src/common/database/pg-errors.ts`, a migration `CreateVideos`. Modify `src/test/create-test-data-source.ts` (`DELETE FROM "videos"` como **primeira** linha do `cleanAllTables`), `src/database/migrations.integration-spec.ts` (importar a nova migration e incluir `Video` nas entidades). Tests: `src/videos/video-slug.util.spec.ts`, `src/videos/entities/video.entity.integration-spec.ts`.

**Interfaces (Produces):** `enum VideoStatus { DRAFT='draft', PROCESSING='processing', READY='ready', FAILED='failed' }`; `class Video` com as colunas do Data Model; `generateVideoSlug(): string`; `isPgUniqueViolationOnColumn(err: unknown, column: string): boolean`.

- [ ] **Step 1: Testes falhando.**
  - `generateVideoSlug` casa com `/^[A-Za-z0-9_-]{11}$/`, e 1000 chamadas dão 1000 valores distintos.
  - Entity integration: persiste com `size_bytes: 10737418240` e lê `typeof size_bytes === 'number'` com o mesmo valor; `duration_seconds` com `2.04` volta como número; `status` default `draft`; slug duplicado lança `QueryFailedError` com `code '23505'`, e `isPgUniqueViolationOnColumn(err,'slug') === true`; apagar o canal remove o vídeo (cascade).
  - `migrations.integration-spec.ts`: o revert/apply bidirecional continua passando com a nova migration.
- [ ] **Step 2:** Rode os três arquivos → FAIL.
- [ ] **Step 3:** Implemente a entidade (transformers para bigint/numeric). Gere a migration com `npm run migration:generate -- src/database/migrations/CreateVideos` e rode `npm run migration:run`.
- [ ] **Step 4:** Os testes do SI passam, mais `npm test -- --runInBand` completo (o `cleanAllTables` mudou).
- [ ] **Step 5: Commit.** `git commit -m "feat(videos): videos table linked to channels with unique slug"`

### Task 8: SI-03.4 — Iniciar upload (`POST /videos`)

**Files:** Create `src/videos/dto/initiate-upload.dto.ts`, `src/videos/videos.service.ts`, `src/videos/videos.controller.ts`, `src/videos/videos.module.ts`. Modify `src/channels/channels.service.ts` (+`findByUserId`), `src/app.module.ts` (importa `VideosModule`), `domain.exception.ts` (+`VideoNotFoundException`, `VideoNotOwnedException`, `InvalidVideoStatusException`, `VideoNotReadyException`, `RangeNotSatisfiableException`, com códigos e HTTP do Error Catalog). Tests: `src/videos/videos.service.spec.ts`, `src/videos/videos.service.integration-spec.ts`, `src/channels/channels.service.integration-spec.ts` (estender), `test/videos.e2e-spec.ts`.

**Interfaces:**
- Consumes: `StorageService.createMultipartUpload/abortMultipartUpload`, `generateVideoSlug`, `isPgUniqueViolationOnColumn`.
- Produces: `ChannelsService.findByUserId(userId: string): Promise<Channel>` (lança `ChannelNotFoundException`, 404 `CHANNEL_NOT_FOUND`); `VideosService.initiateUpload(userId: string, dto: InitiateUploadDto): Promise<InitiateUploadResult>` com `InitiateUploadResult = { id; slug; status; upload_id; part_size_bytes; part_count }`.
- Ordem no service: gerar id → `createMultipartUpload(videos/{id}/original)` → insert (retry de slug até 5×) → se o insert falhar, `abortMultipartUpload` e relança.
- Controller: `@Controller('videos') @SkipThrottle()`.

- [ ] **Step 1: Testes falhando.**
  - Unit: `part_count` é 160 para 10737418240 com parte de 67108864, e 1 para 100 bytes; falha no insert chama `abortMultipartUpload` e relança.
  - Integration: a linha persiste com `status 'draft'`, `channel_id` do usuário, `storage_key === 'videos/' + id + '/original'` e `upload_id` não nulo; colisão de slug (`jest.spyOn` no util devolvendo um slug existente e depois um novo) termina com sucesso.
  - E2E (`describe('POST /videos')`, `beforeEach` com `cleanAllTables` + `throttlerStorage.storage.clear()`, usuário via helper copiado do `auth.e2e-spec`): sem token → 401; válido → 201 com o shape do contrato; `size_bytes: 10737418240` → 201 com `part_count` = `ceil(10737418240/5242880)` = 2048 (parte de teste de 5 MiB); `10737418241` → 400 `VALIDATION_ERROR`; `content_type: 'application/pdf'` → 400.
- [ ] **Step 2:** FAIL. **Step 3:** Implemente. **Step 4:** PASS + tsc + lint.
- [ ] **Step 5: Commit.** `git commit -m "feat(videos): start upload by pre-registering draft video"`

### Task 9: SI-03.5 — Presign de partes, complete e enqueue

**Files:** Create `src/videos/dto/presign-parts.dto.ts`, `src/videos/dto/complete-upload.dto.ts`, `src/queue/queue.module.ts`, `src/queue/queue.constants.ts`, `src/videos/video-processing.producer.ts`. Modify `videos.service.ts`, `videos.controller.ts`, `videos.module.ts`. Tests: `videos.service.spec.ts`, `src/videos/video-processing.producer.spec.ts`, `test/videos.e2e-spec.ts`.

**Interfaces (Produces):**
- `VIDEO_PROCESSING_QUEUE = 'video-processing'`, `PROCESS_VIDEO_JOB = 'process-video'`, `interface ProcessVideoJobData { videoId: string }`.
- `QueueModule` com `BullModule.forRootAsync` lendo `queueConfig`, exportado para App e Worker.
- `VideoProcessingProducer.enqueue(videoId: string): Promise<void>` → `queue.add(PROCESS_VIDEO_JOB, { videoId }, { jobId: videoId, attempts, backoff: { type: 'exponential', delay }, removeOnComplete: true, removeOnFail: 100 })`.
- `VideosService.presignParts(userId, videoId, partNumbers: number[]): Promise<{ parts: { part_number: number; url: string }[] }>`.
- `VideosService.completeUpload(userId, videoId, parts): Promise<{ id; slug; status }>`. Fluxo: dono? → `draft`? → partes = exatamente 1..part_count (senão `INVALID_UPLOAD`, sem chamar o S3) → S3 complete → `headObject` com tamanho ≠ `size_bytes` (senão `deleteObject`, status `failed` com `processing_error: 'size mismatch'` e `INVALID_UPLOAD`) → `UPDATE … SET status='processing', upload_id=NULL WHERE id=$1 AND status='draft'` (0 linhas → `INVALID_VIDEO_STATUS`) → `enqueue`.

- [ ] **Step 1: Testes falhando.**
  - Unit do producer: `queue.add` é chamado com os argumentos exatos acima (`attempts 3`, `delay 5000`).
  - Unit do service: não-dono → `VideoNotOwnedException`; status `processing` → `InvalidVideoStatusException`; partes `[1,3]` com `part_count 3` → `InvalidUploadException` e `completeMultipartUpload` não é chamado; tamanho divergente → `deleteObject` chamado e status `failed`; caminho feliz chama `enqueue(videoId)` depois do update.
  - E2E: presign com o token de outro usuário → 403 `VIDEO_NOT_OWNED`; `part_numbers: [0]` → 400; PUT nas URLs devolvidas → 200 com ETag; complete → 200 `status 'processing'`, e a linha no DB fica `processing` com `upload_id` null; segundo complete → 409 `INVALID_VIDEO_STATUS`.
- [ ] **Step 2–4:** FAIL → implementar → PASS + tsc + lint.
- [ ] **Step 5: Commit.** `git commit -m "feat(videos): presigned multipart parts and completion that enqueues processing"`

### Task 10: SI-03.6 — FfmpegService

**Files:** Create `src/video-worker/ffmpeg.service.ts`, `src/test/video-fixture.ts`. Test `src/video-worker/ffmpeg.service.integration-spec.ts`.

**Interfaces (Produces):**
- `createSampleVideo(seconds: number): Promise<string>` (fixture): `ffmpeg -f lavfi -i testsrc=duration=<s>:size=320x240:rate=25 -f lavfi -i sine=duration=<s> -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest <tmp>.mp4`.
- `FfmpegService.probe(input: string): Promise<VideoProbeResult>`, onde `VideoProbeResult = { durationSeconds: number; width: number; height: number; videoCodec: string; audioCodec: string | null; formatName: string; bitRate: number | null; frameRate: number | null }`. Lança `VideoProbeError` (classe de erro do worker, não DomainException) se não houver stream de vídeo ou duração.
- `FfmpegService.extractThumbnail(input: string, atSeconds: number): Promise<Buffer>` (JPEG em stdout: `-f image2pipe -vcodec mjpeg`).
- `execFile` com args em array, timeout de 120000 ms e `maxBuffer` adequado.

- [ ] **Step 1: Testes falhando** (binários reais): o probe do sample de 2 s dá `durationSeconds` com `toBeCloseTo(2, 0)`, `width 320`, `height 240`, `videoCodec 'h264'`, `audioCodec 'aac'`; o probe de um `.txt` lança `VideoProbeError`; o thumbnail começa com `0xFF 0xD8`; o probe aceita URL HTTP (`StorageService.presignGetObject(key, { internal: true })` de um sample enviado ao MinIO).
- [ ] **Step 2–4:** FAIL → implementar → PASS + tsc + lint.
- [ ] **Step 5: Commit.** `git commit -m "feat(worker): ffprobe metadata and thumbnail extraction"`

### Task 11: SI-03.7 — Worker de vídeo

**Files:** Create `src/video-worker/worker.module.ts`, `src/video-worker/video.processor.ts`, `src/video-worker/video-processing.service.ts`, `src/database/typeorm-options.ts`. Modify `src/worker.ts`, `src/app.module.ts` (usar `buildTypeOrmOptions`). Tests: `src/video-worker/video.processor.spec.ts`, `src/video-worker/video-processing.service.integration-spec.ts`, `test/videos.e2e-spec.ts` (pipeline).

**Interfaces:**
- Consumes: `FfmpegService`, `StorageService`, `QueueModule`, `ProcessVideoJobData`, `Video`.
- Produces: `buildTypeOrmOptions(db: ConfigType<typeof databaseConfig>): TypeOrmModuleOptions`; `VideoProcessingService.process(videoId: string): Promise<void>`, que carrega o vídeo, sai sem erro se estiver ausente ou não estiver `processing`, faz probe e thumbnail em `min(duration*0.1, duration)` sobre a URL interna, `putObject(videos/{id}/thumbnail.jpg, image/jpeg)`, e então `UPDATE … SET status='ready', duration_seconds, metadata, thumbnail_key, processed_at=now() WHERE id AND status='processing'`; `VideoProcessingService.markFailed(videoId: string, message: string): Promise<void>` (corta em 1000 chars, `WHERE status='processing'`).
- `VideoProcessor.process(job)`: chama `process`. No catch, se `job.attemptsMade + 1 >= job.opts.attempts`, chama `markFailed` e registra em log **sem relançar**; senão relança para o BullMQ refazer. É o único catch-sem-throw permitido (regra de background tasks em `nestjs-services.md`).

- [ ] **Step 1: Testes falhando.**
  - Unit do processor: com erro na tentativa 1 de 3, relança e não chama `markFailed`; na tentativa 3 de 3, chama `markFailed(videoId, err.message)` e resolve.
  - Integration do service (DB + MinIO + ffmpeg reais): sample enviado → vídeo `processing` → `process()` → `ready`, `duration_seconds ≈ 2`, `metadata.width === 320`, `thumbnail_key` existente com `headObject().contentType === 'image/jpeg'`. Id inexistente resolve. Vídeo `ready` fica intocado (`processed_at` igual). Bytes aleatórios → `process()` lança `VideoProbeError`.
  - E2E pipeline (exige o container `video-worker` rodando): upload real em 1 parte → complete → polling de `GET /videos/:slug` a cada 1 s até `ready` (timeout 60 s, `jest.setTimeout(120000)`). Falha: 6 MiB aleatórios em 2 partes → espera `failed` com `processing_error` não nulo (timeout 90 s, por causa do backoff de 5 s + 10 s).
- [ ] **Step 2:** FAIL. **Step 3:** Implemente. O `WorkerModule` importa `ConfigModule.forRoot` (mesma lista de load e schema da App), `TypeOrmModule.forRootAsync(buildTypeOrmOptions)`, `TypeOrmModule.forFeature([Video, Channel])`, `StorageModule`, `QueueModule`, `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`. O `worker.ts` chama `enableShutdownHooks()`.
- [ ] **Step 4:** `docker compose restart video-worker && docker compose logs video-worker` sem erro; testes do SI → PASS + tsc + lint.
- [ ] **Step 5: Commit.** `git commit -m "feat(worker): process uploaded videos in background with retries"`

### Task 12: SI-03.8 — Metadados, streaming, download e thumbnail

**Files:** Create `src/videos/video-playback.service.ts`, `src/videos/range.util.ts`, `src/videos/content-disposition.util.ts`. Modify `videos.controller.ts`, `videos.service.ts` (`findBySlug`), `videos.module.ts`. Tests: `src/videos/range.util.spec.ts`, `src/videos/content-disposition.util.spec.ts`, `src/videos/video-playback.service.spec.ts`, `test/videos.e2e-spec.ts`.

**Interfaces (Produces):**
- `parseRangeHeader(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null`. `null` significa "ignorar e responder 200": ausente, malformado ou multi-range.
- `buildAttachmentDisposition(filename: string): string` → `attachment; filename="<ascii seguro>"; filename*=UTF-8''<percent-encoded>`.
- `VideosService.findBySlug(slug): Promise<Video>` (404 `VIDEO_NOT_FOUND`).
- `VideoPlaybackService.openStream(slug, rangeHeader?): Promise<{ status: 200 | 206; headers: Record<string,string>; stream: Readable }>`; `getDownloadUrl(slug): Promise<string>`; `getThumbnailUrl(slug): Promise<string>`. Os três lançam `VideoNotReadyException` se o status ≠ `ready`.
- Controller: rotas `@Public()`; stream com `@Res({ passthrough: true })` definindo status e headers e retornando `StreamableFile`; download/thumbnail com `@Redirect()` dinâmico (302).

- [ ] **Step 1: Testes falhando.**
  - Unit de range para size=1000: `'bytes=0-99'`→`{0,99}`; `'bytes=900-'`→`{900,999}`; `'bytes=-100'`→`{900,999}`; `'bytes=0-5000'`→`{0,999}`; `'bytes=1000-'`→`'unsatisfiable'`; `undefined`, `'items=0-1'` e `'bytes=0-1,5-6'`→`null`.
  - Unit de disposition: `'aula "1".mp4'` não quebra as aspas; `'vídeo.mp4'` gera `filename*=UTF-8''v%C3%ADdeo.mp4`.
  - Unit de playback: `processing` → `VideoNotReadyException`; o range `{0,99}` dá `Content-Range: bytes 0-99/<size>` e `Content-Length: 100`.
  - E2E (sobre o vídeo `ready` do pipeline): `Range: bytes=0-99` → 206, `content-range` `bytes 0-99/<size>` e body com 100 bytes iguais ao arquivo; sem Range → 200 com o body inteiro; `bytes=<size>-` → 416 `RANGE_NOT_SATISFIABLE`; **15 requisições Range seguidas → todas 206** (Review Focus 1); download → 302, e um `fetch(location)` → 200 com `content-disposition` contendo `attachment` e os mesmos bytes; thumbnail → 302 e o `fetch` dá `image/jpeg`; stream de vídeo `draft` → 409 `VIDEO_NOT_READY`; dois uploads geram slugs distintos; slug desconhecido → 404 `VIDEO_NOT_FOUND`.
- [ ] **Step 2–4:** FAIL → implementar → PASS + tsc + lint.
- [ ] **Step 5: Commit.** `git commit -m "feat(videos): range streaming, download and thumbnail by unique slug"`

### Task 13: SI-03.9 — Documentação de IA e projeto + Definition of Done

**Files:** Modify `CLAUDE.md` (raiz), `nestjs-project/CLAUDE.md`, `docs/diagrams/software-arch.mermaid`, `README.md`, `nestjs-project/openapi.json`.

- [ ] **Step 1: CLAUDE.md raiz.** Message Queue `TBD` → `BullMQ (Redis)`. Video Worker com o container `video-worker`, consumindo `video-processing`. Remover "(planejado — Fase 03)" do README. No mermaid: `ContainerQueue(queue, "Message Queue", "Redis + BullMQ", …)`.
- [ ] **Step 2: `nestjs-project/CLAUDE.md`, nova seção "Videos (Phase 03)"**, só com o que existe no código:
  - Serviços `minio` (9000/9001), `minio-init`, `redis` (6379), `video-worker`, e os probes `docker compose exec redis redis-cli ping` e o healthcheck do MinIO.
  - Os 7 endpoints e o fluxo draft → processing → ready/failed.
  - Chaves de storage e os dois endpoints S3 (por que `S3_PUBLIC_ENDPOINT` existe).
  - `@SkipThrottle` no VideosController.
  - O build separado do worker (`dist-worker`, `nest-cli.worker.json`).
  - Os e2e de vídeo exigem o `video-worker` rodando.
  - `setup-test-env.ts`, e ffmpeg presente no container da API para os testes.
- [ ] **Step 3: Coerência.** Para cada caminho de arquivo citado nos CLAUDE.md, rode `ls <caminho>`; para cada rota, `grep -rn "<rota>" nestjs-project/src`. Nada inexistente pode sobrar (é reprova automática).
- [ ] **Step 4: OpenAPI.** `docker compose exec nestjs-api npm run openapi:export`. O `openapi.json` deve listar os paths `/videos…`.
- [ ] **Step 5: Definition of Done** (com `video-worker` up):
  ```bash
  docker compose exec nestjs-api npm test -- --runInBand
  docker compose exec nestjs-api npm run test:e2e
  docker compose exec nestjs-api npx tsc --noEmit; echo "tsc exit=$?"
  docker compose exec nestjs-api npm run lint
  docker compose exec nestjs-api npm run build
  ```
  Esperado: tudo verde, `tsc exit=0`, lint sem erros. Use superpowers:verification-before-completion: só declare pronto com essa saída na tela.
- [ ] **Step 6:** `progress.md` com `Status: completed` e `SIs: 9/9` (ou o N real), testes por SI e observações. Ele é escrito pelo `/implement`; confira.
- [ ] **Step 7: Commit, push e PR.**
  ```bash
  git add -A && git commit -m "docs: document videos module, queue, worker and storage"
  git push -u origin feature/phase-03-videos
  gh pr create --base dev --title "Fase 03 — Upload e Processamento de Vídeos" --body "..."
  ```
  Merge na `dev`. Se quiser `main` atualizada, faça o merge `dev → main` via PR, nunca commit direto.
- [ ] **Step 8: Checklist final** contra os Critérios de Aceite do enunciado, item a item, inclusive `git log main --oneline` sem commits seus fora de merge.
