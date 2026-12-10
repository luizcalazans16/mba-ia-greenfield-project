---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-08T21:47:07-0300"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-08T21:47:07-0300"
issues:
  - id: AMB-1
    status: resolved
    summary: "Public access to ready videos before Phase 04 publication flow"
    resolved_by: clarification
  - id: AMB-2
    status: resolved
    summary: "How the 10GB upload capability is verified by tests"
    resolved_by: clarification
  - id: MD-1
    status: resolved
    summary: "No decision on abandoned uploads (never-completed multipart/drafts)"
    resolved_by: phase-03-videos/TD-09
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._ (Phase 02 delivers the 1:1 channel per user, the global JWT guard with `@Public()`, the domain exception filter and the global throttler that TD-07 exempts with `@SkipThrottle()`.)

### Inherited Constraint Conflicts

_None._ (`phase-02-auth/TD-08` documents `@SkipThrottle()` as the exemption mechanism used by TD-07.)

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._ (No UI scope in this phase.)

## Resolved Issues

- **MD-1** — resolved by `phase-03-videos/TD-09` (storage-side stale multipart expiry; completion of an expired upload marks the video `failed`). Added via `/research`, re-aggregated by `/plan-context`.
- **AMB-1** — clarified by `/plan-resolve` (no TD change): in Phase 03 a video is reachable **by slug only** (link-only; no listing endpoint exists). `GET /videos/:slug` is public for any status (the uploader polls it); `/stream`, `/download` and `/thumbnail` are public but answer `409 VIDEO_NOT_READY` unless `status = ready`. Visibility (public/unlisted) and publication gating stay with Phase 04 ("Visibilidade do vídeo", "Fluxo de rascunho → publicação"), which adds checks on these same routes.
- **AMB-2** — clarified by `/plan-resolve` (no TD change): the 10 GiB capability is proven by layers that do not move 10 GiB: (1) e2e — `POST /videos` with `size_bytes = 10737418240` → 201 with the computed `part_count`, and `10737418241` → 400; (2) e2e — presigning the **last** part number of that 10 GiB draft succeeds and `part_count + 1` is rejected; (3) integration + e2e — a real multipart round-trip against MinIO where the test client PUTs parts straight to storage proves bytes never cross the API; (4) unit — `part_count = ceil(size / part_size)` (160 parts for 10 GiB at 64 MiB). Because the API never receives file bytes, file size does not change API load.
