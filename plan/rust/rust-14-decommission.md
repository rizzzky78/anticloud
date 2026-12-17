# R14 — Decommission & Documentation

**Goal:** Remove what is left of the TS backend, make the docs and agent rules describe the new system, and close the deferred items the migration surfaced.

**Depends on:** R13 (24 h stable) **Unlocks:** —

## 1. Steps (agent actions)

### R14.1 — Remove remnants
- Delete `scripts/backfill-*.ts` and `scripts/setup-fts.ts` (replaced by `anticloud-cli`); remove `RUN_MIGRATIONS` handling from `docker-entrypoint.sh` (or the file itself if it no longer does anything); drop TS-only env vars that only the backend read (`MINIO_*`, `CLAMAV_*`, `GOTENBERG_URL`, `FILE_VERSION_LIMIT`, `DEFAULT_STORAGE_QUOTA_MB`, `EMAIL_*`, `SMTP_URL`, `RESEND_API_KEY`) from `lib/env.ts`. They stay in `.env` for Rust.
- **Accept:** `grep -rn "process.env\|env\.MINIO" lib/ app/` finds only web-side variables.

### R14.2 — Docs
- `README.md` (architecture diagram, stack table), `SETUP.md` (Rust toolchain, `cargo sqlx`, compose profiles gone, pool sizing from R0 §6, `ulimit` for SSE), `STACK.md`, `TEST_RESULT.md` structure, `plan/README.md` (link to `plan/rust/`), `lib/README.md` (what remains in TS and why).
- `CLAUDE.md` / `AGENTS.md`: add the Rust section (stack, `backend/` layout, the conventions from README §8 including the snake_case module exception, "schema changes = new sqlx migration + `prisma db pull`", "the user runs `cargo sqlx prepare` and migrations"), and update the Prisma rule (Prisma is now only Better-Auth's adapter).
- **Accept:** a fresh clone following SETUP.md gets a working local stack.

### R14.3 — Optional follow-ups (only if the user approves each)
- `updatedAt` triggers, if R1.4 was declined and the checklist burden is real.
- Turning `searchVector` maintenance into a DB trigger (removes the "forgot to call `update_search_vector`" risk from R6).
- OpenTelemetry export, and a CI pipeline (R0 §7).
- `AuthUser` disabled-marker check (R8 §3).

## 2. Done means

- No TypeScript file outside the auth bridge talks to Postgres, MinIO, ClamAV, Gotenberg or the job queue.
- `PROGRESS.md` → *Rust Migration* is fully ticked.
