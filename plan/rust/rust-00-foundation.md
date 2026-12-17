# R0 — Workspace Foundation

**Goal:** A compiling Rust workspace with the shared plumbing every later phase uses: config, errors, Postgres, Redis, S3, HTTP skeleton, worker skeleton, health checks, graceful shutdown and container images. No business logic yet, and nothing is routed to it.

**Depends on:** — **Unlocks:** R1

## 1. Configuration contract

`anticloud-core::config::Config` is deserialised once at boot from the environment. It accepts **every variable `lib/env.ts` accepts, with the same names, defaults and bounds**, so one `.env` drives both stacks during the build-out. Validation mirrors the Zod rules: URL parsing, `BETTER_AUTH_SECRET` ≥ 32 chars, `CRON_SECRET` ≥ 16, port ranges, `GOOGLE_CLIENT_ID`/`SECRET` set together, and empty strings counted as unset. Derived flags match too: `email_enabled`, `google_drive_enabled`, `clamav_enabled`, `office_previews_enabled`, `app_origins` (APP_URL first, then TRUSTED_ORIGINS, normalised to origins, de-duplicated).

New variables (also added to `.env.example`, `.env.docker.example`, `.env.test.example`):

| Var | Default | Used by |
|-----|---------|---------|
| `API_BIND` | `0.0.0.0:8080` | api |
| `INTERNAL_API_SECRET` | required, ≥ 32 chars | api ⇄ web bridge (R2) |
| `RUST_API_URL` | `http://anticloud-api:8080` | Next.js server → Rust (R12) |
| `DATABASE_MAX_CONNECTIONS` | `20` api / `10` worker | db pool |
| `RUST_LOG` | `info,anticloud=info,tower_http=info` | tracing |
| `LOG_FORMAT` | `json` in production, `pretty` otherwise | tracing |
| `SHUTDOWN_GRACE_SECONDS` | `30` | api, worker |

A missing or invalid variable prints every problem (like `parseEnv`) and exits non-zero. Secret values are never logged: `Config` has a manual `Debug` that redacts them.

## 2. Shared plumbing (`anticloud-core`)

| Module | Responsibility | TS source it replaces |
|--------|----------------|-----------------------|
| `config` | §1 | `lib/env.ts` |
| `error` | `AppError { code: AppErrorCode, message }`. The codes and statuses are a 1:1 copy of `lib/result.ts`. `IntoResponse` emits `{code,message}`. `From<sqlx::Error>`, `From<redis::RedisError>` and S3 errors map to `INTERNAL` and log the cause. Unique-violation → `CONFLICT` | `lib/result.ts` |
| `db` | `PgPool` built from `DATABASE_URL` (rustls; the `sslmode` in the URL is respected), `acquire_timeout` 5 s, statement timeout via `options=-c statement_timeout=30000` (overridable per query) | `lib/db.ts` |
| `redis` | `RedisHandle { manager: ConnectionManager, client: redis::Client }`, plus `fn dedicated()` for blocking/pubsub connections. `NS` and `key(ns, parts)` replicate `lib/redis.ts` | `lib/redis.ts` |
| `cache` | `get_json` / `set_json(ttl)` / `del` / `del_by_prefix` (SCAN + UNLINK in batches, never KEYS) | `lib/cache.ts` |
| `storage` | Thin `aws_sdk_s3::Client` wrapper built from `MINIO_*`. Only `ensure_bucket()` and `health()` in this phase. Uploads and downloads come in R4 | `lib/storage.ts` (partial) |
| `telemetry` | `init_tracing(config)`, request-id propagation, Redis metric counter helper `incr_metric(name)` (fire-and-forget) | `instrumentation.ts`, metric INCRs |
| `shutdown` | `shutdown_signal()`, which resolves on SIGTERM or Ctrl-C | — |

## 3. Binaries

- **`anticloud-api`**: axum `Router` with `TraceLayer` (request id, method, path, status, latency; no headers or cookies), `SetRequestIdLayer`/`PropagateRequestIdLayer` (`x-request-id`), `CatchPanicLayer` (→ `INTERNAL` JSON), `TimeoutLayer` (30 s default, disabled on streaming routes later), `SetSensitiveRequestHeadersLayer` for `cookie` and `authorization`. Routes: `GET /healthz` (process up) and `GET /readyz` (Postgres `SELECT 1`, Redis `PING`, S3 `HeadBucket` — each with a 2 s timeout, reporting component status without detail). Calls `ensure_bucket()` on boot and logs a failure without exiting, as `instrumentation.ts` does. Graceful shutdown uses `axum::serve(...).with_graceful_shutdown`.
- **`anticloud-worker`**: boots config, pools and tracing, logs "worker ready", then waits for the shutdown signal. The consumer arrives in R9.
- **`anticloud-cli`**: `clap` skeleton with a `version` subcommand. Later phases add subcommands.

## 4. Containers

`backend/Dockerfile` (multi-stage, one build for all three binaries):
1. `chef` stage with `cargo-chef` → `planner` (`recipe.json`) → `builder` (`cargo chef cook --release`, then `cargo build --release --locked` with `SQLX_OFFLINE=true`).
2. `api` target: `gcr.io/distroless/cc-debian12:nonroot`, runs the API binary only, `USER nonroot`.
3. `worker` target: `debian:bookworm-slim` + `poppler-utils ffmpeg fonts-dejavu-core fontconfig ca-certificates` (parity with the current Alpine worker tools), non-root uid 1001.
4. `cli` target: same base as the api target, entrypoint `anticloud-cli`.

`docker-compose.yml` gains `anticloud-api` and `anticloud-worker-rs` services under `profiles: ["rust"]`. They have no published ports, use the same `env_file`, network and `extra_hosts`, and a healthcheck on `/readyz` (api). With the profile they are off by default, so the current deployment is unchanged (README §7).

## 5. Steps (agent actions)

### R0.1 — Workspace scaffold
- `backend/Cargo.toml` (workspace with members, `[workspace.dependencies]` pinned to current stable versions, `[workspace.lints]` with `unsafe_code="forbid"`, clippy `pedantic` warn, `unwrap_used`/`expect_used` warn), `rust-toolchain.toml`, the four crate skeletons, and `.gitignore` for `target/`.
- **Accept:** `cargo check --workspace` succeeds (the user runs it); every crate has a crate-level `//!` doc.

### R0.2 — Config
- `core::config` per §1, with a unit test covering: valid minimal env passes; missing `DATABASE_URL` and short `BETTER_AUTH_SECRET` are both reported in one error; empty `GOOGLE_CLIENT_ID=` counts as unset; only one of the Google pair set → error; `app_origins` normalised and de-duplicated.
- New vars added to the three `.env*.example` files with comments.
- **Accept:** the unit test passes; `Debug` output contains no secret values.

### R0.3 — Error type
- `core::error` per §2. A unit test checks the status for every code and that an `sqlx::Error` turns into `{code:"INTERNAL", message:"Something went wrong"}` with no detail.
- **Accept:** test passes; the JSON shape matches `lib/result.ts#toApiError`.

### R0.4 — Postgres, Redis, S3 handles + cache helpers
- `core::db`, `core::redis`, `core::cache`, `core::storage` (bucket only).
- **Accept:** an integration test (against `docker-compose.test.yml` services) round-trips a cache value and confirms `del_by_prefix` removes only that namespace.

### R0.5 — API & worker skeletons
- §3 for the api, worker and cli binaries, plus `core::telemetry` and `core::shutdown`.
- **Accept:** `/healthz` returns 200; `/readyz` returns 503 with `{"postgres":"down",…}` when Postgres is stopped and 200 when all three are up; SIGTERM drains in-flight requests and exits 0.

### R0.6 — Containers & compose profile
- `backend/Dockerfile`, `backend/.dockerignore`, and compose services under the `rust` profile in `docker-compose.yml`, `docker-compose.local.yml` and `docker-compose.test.yml`.
- **Accept:** `docker compose --profile rust build` produces three images; `docker compose up` **without** the profile starts exactly the services it started before.

## 6. Risks & ceilings

- **Pool sizing:** API (20) + worker (10) + Next.js Prisma (Better-Auth only after R12) must fit Postgres `max_connections`. Document it in SETUP (R14).
- **Dragonfly:** only commands it supports are used (`BLMOVE`, `PSUBSCRIBE`, `ZRANGEBYSCORE … LIMIT`, `UNLINK`, `SCAN`), which today's TS already proves.

## 7. Deferred (add when …)

- OpenTelemetry export: add `tracing-opentelemetry` when a collector exists.
- CI pipeline: none exists today. Add `fmt --check`, `clippy -D warnings`, `sqlx prepare --check` and `test` when a CI runner is set up.
