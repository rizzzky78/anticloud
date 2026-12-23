# Progress

Legend: `[ ]` todo · `[~]` in progress · `[x]` done. Tick steps as you finish them. Plan: [`plan/`](plan/README.md).

## P0 — Foundation
- [x] 0.1 env contract  · 0.2 prisma · 0.3 redis · 0.4 minio · 0.5 errors · 0.6 lib layout

## P1 — Auth
- [x] 1.1 better-auth · 1.2 route · 1.3 redis session · 1.4 middleware · 1.5 rate-limit · 1.6 login UI

## P2 — RBAC
- [x] 2.1 models · 2.2 resolver · 2.3 perm cache · 2.4 perm middleware · 2.5 role mgmt

## P3 — Storage core
- [x] 3.1 file model · 3.2 upload · 3.3 download · 3.4 replace · 3.5 hardening

## P4 — File metadata
- [x] 4.1 mutations · 4.2 meta cache · 4.3 date grouping · 4.4 public/private · 4.5 unowned/orphan

## P5 — Lifecycle config
- [x] 5.1 ttl/soft-delete · 5.2 presigned · 5.3 read-only · 5.4 mention-gate · 5.5 config surface

## P6 — Tags & mentions
- [x] 6.1 tag schema · 6.2 tag write/freq · 6.3 autocomplete · 6.4 mention schema · 6.5 mention/notify · 6.6 notif UI

## P7 — Notes
- [x] 7.1 schema · 7.2 read/write · 7.3 cache · 7.4 history · 7.5 UI

## P8 — Search
- [x] 8.1 index · 8.2 scoped query · 8.3 cache · 8.4 filters · 8.5 UI

## P9 — Jobs · bulk · compression
- [x] 9.1 job infra · 9.2 expiry cron · 9.3 bulk sync · 9.4 bulk async · 9.5 compression

## P10 — Audit & observability
- [x] 10.1 audit model · 10.2 backfill · 10.3 query · 10.4 metrics · 10.5 counters

## P11 — Security hardening
- [x] 11.1 role input · 11.2 single resolver · 11.3 safe content · 11.4 data minimization · 11.5 collab gates · 11.6 HTTP deploy

## P12 — Reliability & maintenance
- [x] 12.1 job queue · 12.2 maintenance · 12.3 archive serving · 12.4 input normalization · 12.5 fixes · 12.6 telemetry

## P13 — File versions
- [x] 13.1 schema · 13.2 versioned replace · 13.3 restore/delete/download · 13.4 UI

## P14 — Sharing v2
- [x] 14.1 share tiers · 14.2 expiring grants + notify · 14.3 shared views · 14.4 share links · 14.5 UI

## P15 — Groups
- [x] 15.1 schema · 15.2 resolver · 15.3 group management · 15.4 group sharing

## P16 — Folders as entities
- [x] 16.1 schema · 16.2 inherited access · 16.3 folder operations · 16.4 folder sharing · 16.5 UI

## P17 — Personal views & browser UX
- [x] 17.1 starred · 17.2 recent · 17.3 sorting · 17.4 folder upload · 17.5 navigation

## P18 — Thumbnails
- [x] 18.1 schema + sharp · 18.2 generation · 18.3 serving

## P19 — Account security
- [x] 19.1 two-factor · 19.2 password change · 19.3 sessions · 19.4 profile picture

## P20 — Storage quota & usage
- [x] 20.1 quota model · 20.2 admin quota · 20.3 storage page

## P21 — Notifications v2
- [x] 21.1 notify helper · 21.2 real-time stream · 21.3 new events

## P22 — Admin user lifecycle
- [x] 22.1 disabled accounts · 22.2 session cache · 22.3 lifecycle actions · 22.4 UI

## P23 — Checksums & duplicates
- [x] 23.1 schema · 23.2 streaming hash · 23.3 duplicate detection · 23.4 docs

## P24 — Google Drive integration (optional)
- [x] 24.1 config/schema/consent · 24.2 client + worker · 24.3 cascades · 24.4 actions + UI · 24.5 docs

## P25 — Antivirus scanning (ClamAV)
- [~] 25.1 infra + env · 25.2 schema · 25.3 clamd client · 25.4 scan job + producers · 25.5 enforcement · 25.6 UI · 25.7 quarantine + metrics · 25.8 backfill + docs — implemented and merged; acceptance pending `prisma migrate` + manual checks

## P26 — Previews for all file types
- [~] 26.1 infra (Gotenberg + worker tools) · 26.2 schema · 26.3 renderer pipeline · 26.4 producers + lifecycle · 26.5 serving + UI fallback · 26.6 backfill + docs — implemented and merged; acceptance pending `prisma migrate` + manual checks

## P27 — Image tools
- [x] 27.1 prove the model in a browser (HTTP and secure) · 27.2 model delivery
- [x] 27.3 shared parts · 27.4 compressor · 27.5 background remover
- [ ] 27.6 build and docs done; open: both tools checked on the intranet address and through the tunnel

---

# UI Progress

Plan: [`plan/ui/`](plan/ui/README.md). `⛔` = blocked on backend Phase 10.

- [x] **UI0 Shell** — 00.1 layout · 00.2 sidebar · 00.3 header · 00.4 providers · 00.5 primitives · 00.6 access helper
- [x] **UI1 Auth** — 01.1 sign-in · 01.2 sign-up · 01.3 layout · 01.4 routing
- [x] **UI2 Browser** — 02.1 page · 02.2 row/bucket · 02.3 actions · 02.4 states · 02.5 paging/folders
- [x] **UI3 Upload** — 03.1 dialog · 03.2 progress · 03.3 queue · 03.4 replace · 03.5 folder target
- [x] **UI4 Detail** — 04.1 page · 04.2 preview/download · 04.3 edits · 04.4 config panel · 04.5 delete/recover
- [x] **UI5 Collab** — 05.1 tags · 05.2 mentions · 05.3 notes · 05.4 history
- [x] **UI6 Sharing** — 06.1 share dialog · 06.2 access summary · 06.3 gated entry
- [x] **UI7 Search** — 07.1 palette · 07.2 results page · 07.3 filters · 07.4 states
- [x] **UI8 Notifications** — 08.1 badge · 08.2 popover · 08.3 page
- [x] **UI9 Admin** — 09.1 guard · 09.2 roles · 09.3 recycle bin · 09.4 audit · 09.5 jobs (metrics)
- [x] **UI10 Settings** — 10.1 shell · 10.2 profile · 10.3 appearance · 10.4 account/sign-out
- [x] **UI11 Bulk** — 11.0 job-status read · 11.1 select · 11.2 bulk dl · 11.3 polling · 11.4 compress · 11.5 jobs drawer
- [x] **UI12 Background uploads** — parallel queue (3 at once) · cancel drops partial blob · uploads survive dialog close/navigation · reload guard + interrupted-upload retry · stale multipart sweep
- [x] **UI13 Guest shell** — /public uses the app frame; account-only nav, upload, search, notifications, tasks disabled or hidden for guests

---

# Rust Migration

Plan: [`RUST_MIGRATION.md`](RUST_MIGRATION.md) (work packages: §9.2). Big-bang cutover at R13; `main` must not be deployed on the old topology after R12.1.

## R0 — Workspace foundation
- [x] 0.1 workspace · 0.2 config · 0.3 error · 0.4 db/redis/s3/cache · 0.5 api+worker skeletons · 0.6 containers + compose profile

## R1 — Schema ownership (sqlx)
- [x] 1.1 baseline · 1.2 baseline marking + migrate · 1.3 typed rows/enums · 1.4 updatedAt defaults (pre-approved, §12) · 1.5 prisma demotion

## R2 — Identity bridge & edge security
- [x] 2.1 session verify · 2.2 internal auth bridge · 2.3 edge middleware · 2.4 caddy gateway

## R3 — Authorization
- [x] 3.1 pure resolver · 3.2 folder model · 3.3 cached access · 3.4 SQL mirror + property test · 3.5 write gates

## R4 — Object storage & file bytes
- [x] 4.1 storage/checksum/sniff · 4.2 scan/password/quota gates · 4.3 download routes · 4.4 upload routes (core::content; search index, duplicates and Drive-sync hooks wired at the wave-3 merge)

## R5 — Files, folders & lifecycle
- [x] 5.1 listings · 5.2 detail + mutations · 5.3 folders · 5.4 lifecycle/config · 5.5 versions/integrity/storage

## R6 — Collaboration
- [x] 6.1 audit write · 6.2 notify + SSE · 6.3 notifications · 6.4 tags/mentions · 6.5 notes · 6.6 search · 6.7 audit read

## R7 — Sharing
- [x] 7.1 user shares · 7.2 groups · 7.3 folder shares · 7.4 share links core · 7.5 public share routes (incl. drop upload) · 7.6 email

## R8 — Admin & operations
- [x] 8.1 user lifecycle · 8.2 roles/quotas/search · 8.3 jobs/quarantine/recycle bin · 8.4 metrics/cron (live Better-Auth checks listed in w4a-admin-users.md for the user)

## R9 — Worker core
- [x] 9.1 queue library · 9.2 consumer + scheduler · 9.3 maintenance

## R10 — Worker handlers
- [x] 10.1 compression · 10.2 bulk archive · 10.3 preview renderers · 10.4 thumbnail job + backfills

## R11 — Integrations
- [x] 11.1 clamd client · 11.2 scan job + backfill · 11.3 oauth token compat · 11.4 drive jobs + endpoints (live EICAR and Google project checks are user steps)

## R12 — Next.js rewiring
- [x] 12.1 deploy guard + client · 12.2 actions → wrappers · 12.3 pages → API · 12.4 proxy slimming · 12.5 delete TS backend

## R13 — Parity & cutover
- [x] 13.1 parity harness (self-check: 0 diffs) · 13.3 final compose
- [ ] 13.2 gates: G1–G5 and G7 pass on a local stack (`TEST_RESULT.md`, `backend/docs/g4-parity.md`, `backend/docs/g7-audit.md`); G6 load test needs staging (user)
- [ ] 13.4 rollback rehearsal (user) · 13.5 production cutover (user)

## R14 — Decommission & docs
- [x] 14.1 remnants · 14.2 docs + agent rules
- [ ] 14.3 optional follow-ups (only if approved)
