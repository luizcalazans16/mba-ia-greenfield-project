---
kind: phase
name: phase-03-videos
status: dirty
issue_count: 3
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-08T21:45:55-0300"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-08T21:45:14-0300"
issues:
  - id: AMB-1
    status: open
    summary: "Public access to ready videos before Phase 04 publication flow"
  - id: AMB-2
    status: open
    summary: "How the 10GB upload capability is verified by tests"
  - id: MD-1
    status: open
    summary: "No decision on abandoned uploads (never-completed multipart/drafts)"
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

- **AMB-1** — Capability "Reprodução via streaming" plus TD-07 (public `/videos/:slug/stream|download|thumbnail`) make a `ready` video reachable by anyone with the slug, but neighbor Phase 04 owns "Fluxo de rascunho → publicação" and "Visibilidade do vídeo: público ou unlisted". It is not stated which side of the boundary access control falls on in this phase: (a) public by slug as soon as `ready` (link-only, no listing), visibility gating added in Phase 04; (b) owner-only until Phase 04.
- **AMB-2** — Capability "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance" (and the deliverable "upload de até 10GB funcional") has no stated verification strategy: moving 10GB inside the automated suite is impractical, and no layer is named for proving the limit.

### Missing Decisions

- **MD-1** — TD-02 chooses multipart upload but no TD decides what happens to uploads that are started and never completed (open multipart uploads keep their parts in storage; `draft` rows remain). `docs/project-plan.md` § Pontos de Atenção flags storage growth/cost as a concern.

### Dependency Gaps

_None._ (Phase 02 delivers the 1:1 channel per user, the global JWT guard with `@Public()`, the domain exception filter and the global throttler that TD-07 exempts with `@SkipThrottle()`.)

### Inherited Constraint Conflicts

_None._ (`phase-02-auth/TD-08` documents `@SkipThrottle()` as the exemption mechanism used by TD-07.)

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._ (No UI scope in this phase.)

## Resolved Issues

_No issues resolved yet._
