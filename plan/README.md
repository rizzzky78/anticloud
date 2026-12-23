# Anticloud — Implementation Plan (Index)

A Nextcloud-style file platform on **Next.js 16 (App Router) · TypeScript · Better-Auth · shadcn/ui** with a **Rust (axum · tokio · sqlx)** backend on **PostgreSQL · Redis · MinIO**.

> **Read this first:** phases 0–26 were written for, and first built on, a TypeScript backend. They remain the spec of *what* each feature does. Where they name server modules, route handlers, `worker.ts` or Prisma queries, that code now lives in [`backend/`](../backend). See [`RUST_MIGRATION.md`](../RUST_MIGRATION.md) for *how* it is built.

This plan is split into **phases**. Each phase is a self-contained file with ordered, agent-executable steps, deliverables, and acceptance criteria. Work phases **in order** — later phases assume the contracts built earlier.

> Source of truth for *what* to build: [`../DESCRIPTION_PLAN.md`](../DESCRIPTION_PLAN.md).
> These phase files define *how* and *in what order*.

## Phase Map

| # | Phase | File | Depends on | DESCRIPTION_PLAN § |
|---|-------|------|-----------|--------------------|
| 0 | Foundation & Infrastructure | [phase-00-foundation.md](phase-00-foundation.md) | — | 3, 12, 13 |
| 1 | Authentication | [phase-01-auth.md](phase-01-auth.md) | 0 | 1, 13 |
| 2 | RBAC & Permission Resolution | [phase-02-rbac.md](phase-02-rbac.md) | 1 | 2, 12, 13 |
| 3 | File Storage Core | [phase-03-storage-core.md](phase-03-storage-core.md) | 2 | 3, 9 |
| 4 | File Metadata & Organization | [phase-04-file-metadata.md](phase-04-file-metadata.md) | 3 | 4, 5, 9 |
| 5 | File Lifecycle & Configuration | [phase-05-lifecycle-config.md](phase-05-lifecycle-config.md) | 4 | 4 |
| 6 | Tags & Mentions | [phase-06-tags-mentions.md](phase-06-tags-mentions.md) | 4 | 7 |
| 7 | File Notes | [phase-07-notes.md](phase-07-notes.md) | 4 | 8 |
| 8 | Search | [phase-08-search.md](phase-08-search.md) | 6, 7 | 6 |
| 9 | Jobs · Bulk Download · Compression | [phase-09-jobs-bulk-compression.md](phase-09-jobs-bulk-compression.md) | 3, 5 | 10, 11, 14 |
| 10 | Audit & Observability | [phase-10-audit-observability.md](phase-10-audit-observability.md) | 1 | 15 |
| 11 | Security Hardening | [phase-11-security-hardening.md](phase-11-security-hardening.md) | 0–10 | review |
| 12 | Reliability & Maintenance | [phase-12-reliability.md](phase-12-reliability.md) | 11 | review |
| 13 | File Versions | [phase-13-file-versions.md](phase-13-file-versions.md) | 12 | — |
| 14 | Sharing v2 (users + links) | [phase-14-sharing.md](phase-14-sharing.md) | 13 | — |
| 15 | Groups | [phase-15-groups.md](phase-15-groups.md) | 14 | — |
| 16 | Folders as Entities | [phase-16-folders.md](phase-16-folders.md) | 15 | — |
| 17 | Personal Views & Browser UX | [phase-17-browser-ux.md](phase-17-browser-ux.md) | 16 | — |
| 18 | Thumbnails | [phase-18-thumbnails.md](phase-18-thumbnails.md) | 12 | — |
| 19 | Account Security | [phase-19-account-security.md](phase-19-account-security.md) | 11 | — |
| 20 | Storage Quota & Dashboard | [phase-20-quota-dashboard.md](phase-20-quota-dashboard.md) | 13 | — |
| 21 | Notifications v2 | [phase-21-notifications.md](phase-21-notifications.md) | 14 | — |
| 22 | Admin User Lifecycle | [phase-22-admin-users.md](phase-22-admin-users.md) | 19 | — |
| 23 | Checksums & Duplicates | [phase-23-checksums.md](phase-23-checksums.md) | 13 | — |
| 24 | Google Drive Integration (optional) | [phase-24-google-drive.md](phase-24-google-drive.md) | 9, 13, 16, 19 | — |
| 25 | Antivirus Scanning (ClamAV) | [phase-25-antivirus.md](phase-25-antivirus.md) | 12, 13, 21, 23, 24 | — |
| 26 | Previews for All File Types | [phase-26-file-previews.md](phase-26-file-previews.md) | 12, 18 (integrates with 25) | — |
| 27 | Image Tools (background remover, bulk compressor) | [phase-27-image-tools.md](phase-27-image-tools.md) | 26 | — |

## Rust Backend

The backend and worker were rebuilt in Rust, with Next.js kept as the web client and Better-Auth host. The plan, architecture decisions and engineering rules live in [`RUST_MIGRATION.md`](../RUST_MIGRATION.md) (phases `R0`…`R14`), and its open steps are tracked under *Rust Migration* in [`PROGRESS.md`](../PROGRESS.md).

## UI Plan

Frontend is planned separately in [`plan/ui/`](ui/README.md) — phased screens (`ui-00`…`ui-11`) bound to the handlers above, built only from existing shadcn/ui components.

## Architecture Pillars (hold across all phases)

1. **Identity & access** — Better-Auth at the gate; Redis answers session/permission questions, not the DB.
2. **File lifecycle** — MinIO owns binary; PostgreSQL owns relational truth (names, paths, tags, perms). Metadata ops never touch MinIO.
3. **Metadata intelligence** — tags, notes, mentions, search, audit all live in PostgreSQL; Redis caches the hot path.

## Hard Rules (every phase)

- **Secrets**: environment only — never hardcode. Validate env at boot (`lib/env.ts` for the web, `backend/crates/core/src/config.rs` for Rust).
- **Auth**: Better-Auth only. No custom auth.
- **DB**: sqlx with bound parameters in Rust; Prisma only as Better-Auth's adapter. No string-built SQL. Schema changes are new additive files in `backend/migrations/`.
- **Inputs**: validate every request in Rust (`validator`). Zod in forms and server actions is for early feedback.
- **Errors**: graceful; never leak stack traces or private metadata.
- **Next.js 16**: APIs differ from training data. **Read `node_modules/next/dist/docs/` for the relevant guide before writing code.**
- **UI**: use existing shadcn/ui components + current color scheme. Do not modify `components/ui/*`.
- **Naming**: files `kebab-case`, components `PascalCase`, server actions in `actions/`, web utils in `lib/`, API routes in `backend/crates/api/src/routes/` (Rust modules are `snake_case`).

## Working Agreement (per agent action)

Each numbered step in a phase is one agent unit of work. When you complete a step:
1. Implement only that step's deliverables.
2. Verify against the step's acceptance criteria.
3. Tick the matching line in [`../PROGRESS.md`](../PROGRESS.md).

Do not start a phase whose dependencies are unchecked in PROGRESS.md.
