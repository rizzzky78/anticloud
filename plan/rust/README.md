# Anticloud — Rust Backend Migration Plan (Index)

**Breaking change.** Every backend system and the background worker move from TypeScript (Next.js route handlers, server actions, `lib/*`, `worker.ts`) to **Rust**. Next.js stays as the **app client**: it renders pages (RSC) and calls the Rust API. It also keeps **Better-Auth** as the identity service. PostgreSQL, Redis (Dragonfly), MinIO, ClamAV and Gotenberg stay as they are.

Work the phases **in order**. Each numbered step is one agent action with its own acceptance criteria. Tick it in [`../../PROGRESS.md`](../../PROGRESS.md) (section *Rust Migration*) once those criteria pass. Don't start a phase whose dependencies are unchecked.

> What the product does is unchanged: the existing phases in [`../`](../README.md) remain the functional spec. These files only cover **how it gets rebuilt in Rust and switched over**. The goal is behavioural parity, not new features.

## 1. Decisions (agreed 2026-12-17)

| # | Topic | Decision | Consequence |
|---|-------|----------|-------------|
| D1 | Auth owner | **Better-Auth stays** in Next.js (`/api/auth/*`) as the only identity service | Rust writes no sign-in, password or 2FA code. It **verifies** the Better-Auth session (signed cookie + Redis `session:<token>`). Password-hash and session-mutation needs go through an internal auth bridge in Next.js (R2) |
| D2 | Schema owner | **sqlx migrations in Rust** | The live schema becomes the `0001_baseline` migration (R1). Prisma is demoted to Better-Auth's adapter, and `schema.prisma` is synced with `prisma db pull` after each Rust migration |
| D3 | Edge routing | **Caddy gateway** on `:3070` | `/api/*` except `/api/auth/*` goes to Rust; everything else goes to Next.js. Same origin, so cookies, CSRF and SSE keep working. Next.js calls Rust over the private network |
| D4 | Cutover | **Big-bang** | The Rust backend is built alongside the TS one on `main`. Nothing routes to Rust until R13 switches the whole stack in one release. Rollback means redeploying the previous images (no destructive DB change before cutover) |

## 2. Target topology

```mermaid
flowchart LR
  B[Browser] -->|:3070 / Cloudflare tunnel| C[Caddy gateway]
  C -->|/api/auth/*, pages, _next| W[Next.js web<br/>RSC + Better-Auth]
  C -->|/api/* bytes, SSE, share links| A[anticloud-api<br/>Rust · axum]
  W -->|internal HTTP /api/v1/*<br/>cookie + client IP forwarded| A
  A -->|/api/internal/auth/*<br/>INTERNAL_API_SECRET| W
  A --> P[(PostgreSQL)]
  A --> R[(Redis / Dragonfly)]
  A --> M[(MinIO)]
  K[anticloud-worker<br/>Rust · tokio] --> P & R & M
  K --> CL[clamav :3310]
  K --> G[gotenberg :3000]
  W --> R
  W --> P
```

- **Next.js keeps:** pages, client components, `proxy.ts` (CSP nonce and page redirects only), Better-Auth (`lib/auth.ts`, `lib/auth-client.ts`, Prisma for its adapter, Redis for its secondary storage and throttle), the internal auth bridge, and thin `actions/*` wrappers that call Rust.
- **Rust owns:** all business logic, SQL, object storage, file bytes, SSE, share-link routes, cron, metrics, the job queue and every job handler.
- **Network trust boundary:** neither `anticloud-api` nor `anticloud-worker` publishes a port. Only Caddy and Next.js can reach the API. Caddy overwrites `X-Client-IP` on every request.

## 3. Rust stack

| Concern | Choice | Why |
|---------|--------|-----|
| Toolchain | Rust stable, edition 2024, pinned in `rust-toolchain.toml` | Reproducible builds |
| Async runtime | `tokio` (multi-thread) | Ecosystem default |
| HTTP | `axum` 0.8, `tower`, `tower-http` (trace, request-id, timeout, catch-panic, sensitive-headers) | Boring, composable, streaming bodies |
| SQL | `sqlx` (postgres, `runtime-tokio`, `tls-rustls`, `macros`, `migrate`, `chrono`, `uuid`, `json`) with compile-time-checked `query!`/`query_as!` and a committed `.sqlx/` offline cache | The codebase already relies on raw SQL (FTS, CTEs, isolation gates). Compile-time checks replace Prisma's type safety |
| Redis | `redis` crate (`tokio-comp`, `connection-manager`) with a multiplexed `ConnectionManager`, plus dedicated connections for `BLMOVE` and `PSUBSCRIBE` | Same single-client-plus-duplicates model as today. Dragonfly-compatible commands only |
| Object storage | `aws-sdk-s3` with a custom endpoint and `force_path_style` | Works with MinIO, R2, S3 and B2 (same `MINIO_*` contract). Multipart, ranged GET, presign |
| Validation | `serde` + `validator` derive, plus hand-written normalisers ported from `lib/paths.ts` | Replaces Zod at the trust boundary |
| Errors | `thiserror` for domain errors, one `AppError` enum → `{code, message}` with the **same codes and HTTP statuses** as `lib/result.ts` | Frontend error handling is unchanged. No stack traces leak |
| OpenAPI | `utoipa` (+ `utoipa-axum`) → `openapi.json` → `openapi-typescript` types + `openapi-fetch` client in Next.js | One typed contract between Rust and Next.js |
| Logging/tracing | `tracing`, `tracing-subscriber` (JSON in production, pretty in development), `RUST_LOG` | Structured logs with request ids |
| Crypto (compat) | `hmac`, `sha2`, `scrypt`, `subtle`, `chacha20poly1305` (XChaCha20), `rand`, `base64` | Reads and writes the existing token, cookie and hash formats byte-for-byte (§5) |
| IDs | `cuid` (cuid1, matching Prisma `cuid()`) and `uuid` v4 (matching `File.id @default(uuid())`) | Same ID shapes as existing rows |
| Archives | `async_zip` (tokio, stored entries), `async-compression` (gzip) | Streaming ZIP/gzip without buffering whole files |
| Images | `image` + `fast_image_resize`, `resvg` for SVG, `webp` (bundled libwebp, lossy q72); `pdftoppm`, `ffmpeg` and Gotenberg as external processes/services | Covers `sharp` without linking libvips |
| Mime sniffing | `infer` + the extension table ported from `lib/file-sniff.ts` | |
| Email | `lettre` (SMTP, rustls) + Resend over `reqwest`, `askama` templates | Same `EMAIL_FROM` / `RESEND_API_KEY` / `SMTP_URL` contract |
| HTTP client | `reqwest` (rustls) | Gotenberg, Google OAuth/Drive, Resend |
| Tests | `cargo test`, `#[sqlx::test]` (ephemeral database per test), real Redis/MinIO from `docker-compose.test.yml` | No mocks of our own infrastructure |

## 4. Workspace layout

```
backend/
  Cargo.toml              # workspace: shared deps, [workspace.lints], release profile (lto="thin", codegen-units=1)
  rust-toolchain.toml
  .sqlx/                  # sqlx offline query metadata (committed; `cargo sqlx prepare --workspace`)
  migrations/             # sqlx migrations — the schema source of truth (D2)
  crates/
    core/    anticloud-core    # config, error, db, redis, storage, session verify, access control,
                               # domain services (files, folders, shares, …), job producer, notify, audit, cache
    api/     anticloud-api     # axum binary: middleware, extractors, routes per domain, OpenAPI
    worker/  anticloud-worker  # tokio binary: queue consumer, scheduler, job handlers
    cli/     anticloud-cli     # clap binary: migrate/baseline, backfills, openapi export, cache flush
```

Inside `core`, each domain is one module (`files/`, `folders/`, `shares/`, …) with a `service.rs` holding the business rules and SQL, and plain `types.rs` DTOs. **No repository traits:** there is exactly one implementation (Postgres), and tests run against a real database through `#[sqlx::test]`. The `api` crate only parses requests, calls services and maps errors.

## 5. Compatibility contract (must hold byte-for-byte)

The Rust services read and write state that Better-Auth, existing rows and existing cookies already depend on. Every item here has a test in the phase that ports it.

| Item | Format (from current TS) | Ported in |
|------|--------------------------|-----------|
| Session cookie | `better-auth.session_token` or `__Secure-better-auth.session_token` = url-encoded `<token>.<base64(HMAC-SHA256(token, BETTER_AUTH_SECRET))>` | R2 |
| Session record | Redis `session:<token>` → JSON `{ session, user }` (Better-Auth secondary storage). Rust **reads only** | R2 |
| User session index | Redis `session:active-sessions-<userId>` (written by Better-Auth, mutated only through the bridge) | R2 |
| Share token | URL token = base64url(HMAC-SHA256(`share-token:<nonce>`)); column = hex(SHA-256(url token)); legacy plain tokens are still accepted | R7 |
| Share/file password hash | `scrypt:<b64url salt16>:<b64url hash32>`, Node scrypt defaults (N=16384, r=8, p=1) | R5, R7 |
| Grant cookie | `ac_share_<linkId>` = b64url(HMAC(`share-grant:<id>:<token>:<passwordHash>`)) | R7 |
| Unlock cookie | `ac_file_<fileId>` = b64url(HMAC(`file-unlock:<id>:<accessPasswordHash>`)) | R5 |
| Share OTP | Redis `share:otp:<linkId>` = hex(SHA-256(`<linkId>:<code>`)), plus `:tries`, TTL 600 s, max 5 tries | R7 |
| OAuth tokens | `account.accessToken/refreshToken` = hex(nonce24 ‖ XChaCha20-Poly1305(ciphertext‖tag)), key = SHA-256(BETTER_AUTH_SECRET); `$ba$<v>$` envelope accepted on read | R11 |
| Job queue | `job:queue`, `job:processing`, `job:delayed` (zset, score = due ms), `job:scan:{queue,processing,delayed}`; `job` table status machine; payload JSON shapes per `JobType` | R9 |
| Rate-limit keys | `ratelimit:<key>` sliding-window sorted sets (member `<ms>:<uuid>`, score = ms), same key names as `lib/rate-limit.ts` (`token-route:<ip>`, `upload:<userId>`, `replace:<userId>`), shared with Better-Auth's `signin:*` / `2fa:*` throttles | R2 |
| Notifications | Redis pub/sub channel `NOTIFY_CHANNEL_PREFIX<userId>`, same JSON payload | R6 |
| Metrics | Redis counters `metrics:*`, same Prometheus names on `/api/metrics` | R8 |
| IDs / timestamps | cuid1 for cuid models, uuid v4 for `File`; Prisma `@updatedAt` is client-side, so every Rust `UPDATE` sets `"updatedAt"` (until R1.4 adds DB triggers) | R1 |
| Object keys | `buildObjectKey` prefixes and shapes from `lib/storage.ts` | R4 |
| Error body | `{ code, message }` with the `lib/result.ts` codes and statuses | R0 |

**Cache namespaces** (`perm:`, `filemeta:`, `search:`, `usage:`, `folders:`, `tags:`) hold TS-shaped JSON, so they are **flushed at cutover** (R13) instead of being kept compatible. `session:`, `ratelimit:`, `job:`, `share:` and `metrics:` are kept.

## 6. Phase map

| # | Phase | File | Depends on |
|---|-------|------|-----------|
| R0 | Workspace foundation | [rust-00-foundation.md](rust-00-foundation.md) | — |
| R1 | Schema ownership (sqlx) | [rust-01-schema.md](rust-01-schema.md) | R0 |
| R2 | Identity bridge & edge security | [rust-02-identity-edge.md](rust-02-identity-edge.md) | R1 |
| R3 | Authorization (RBAC, shares, groups, folders) | [rust-03-authorization.md](rust-03-authorization.md) | R2 |
| R4 | Object storage & file bytes | [rust-04-storage-bytes.md](rust-04-storage-bytes.md) | R3 |
| R5 | Files, folders & lifecycle | [rust-05-files-folders.md](rust-05-files-folders.md) | R4 |
| R6 | Collaboration: tags, mentions, notes, notifications, search, audit | [rust-06-collaboration.md](rust-06-collaboration.md) | R5 |
| R7 | Sharing: user shares, groups, share links, email | [rust-07-sharing.md](rust-07-sharing.md) | R6 |
| R8 | Admin & operations endpoints | [rust-08-admin-ops.md](rust-08-admin-ops.md) | R7 |
| R9 | Worker core: queue, scheduler, maintenance | [rust-09-worker-core.md](rust-09-worker-core.md) | R4 |
| R10 | Worker handlers: compression, archives, previews, checksums | [rust-10-worker-handlers.md](rust-10-worker-handlers.md) | R9, R5 |
| R11 | Integrations: ClamAV scanning, Google Drive | [rust-11-integrations.md](rust-11-integrations.md) | R10, R7 |
| R12 | Next.js rewiring (app client) | [rust-12-frontend-rewire.md](rust-12-frontend-rewire.md) | R8, R11 |
| R13 | Parity verification & big-bang cutover | [rust-13-parity-cutover.md](rust-13-parity-cutover.md) | R12 |
| R14 | Decommission & documentation | [rust-14-decommission.md](rust-14-decommission.md) | R13 |

R9 can start once R4 is done. Its handlers (R10/R11) wait for the domain services they reuse.

## 7. Release safety under big-bang (D4)

- **R0–R11** add only `backend/` plus compose services under a `rust` profile. The running product is untouched, and `main` stays deployable on the old topology.
- **R12** rewires Next.js to the Rust API. From the first R12 commit on, `main` **must not be deployed** with the old topology. `deploy.sh` gets a guard that refuses to deploy without the Caddy/Rust services (R12.1).
- **R13** is the single release. Rollback = redeploy the last pre-R12 images. This works because no migration before or during cutover drops or renames anything the TS code reads (§8).

## 8. Hard rules (every phase)

- **Secrets** come from the environment only. Rust reads the **same variable names** as `lib/env.ts` (plus the new ones listed in R0), validated at boot. A bad config fails fast.
- **No custom auth** (D1). Rust never hashes user passwords, never issues sessions and never writes `session:*` keys.
- **SQL:** sqlx macros with bound parameters only. `format!`-built SQL is forbidden. The one dynamic area (search filters, list sorting) uses `sqlx::QueryBuilder` with `push_bind`, and sort columns are picked from enums.
- **Input:** every request DTO is validated (`validator`) and normalised (path/name rules ported from `lib/paths.ts`) before it reaches a service.
- **Errors:** handlers return `Result<_, AppError>`. Unexpected errors are logged with the request id and become `INTERNAL`. Panics are caught by `CatchPanicLayer` and never leak a body.
- **Migrations are additive until R14.** No drop, rename or type change of a column the TS code reads, so the rollback in §7 stays possible.
- **Conventions:** crates use kebab-case package names (`anticloud-api`). Module files are `snake_case.rs` because the Rust compiler requires it; this is the one exception to the kebab-case rule. Doc comments use `///` and `//!` (the Rust form of the TSDoc rule). No `// -----` separators. `unsafe_code = "forbid"` and clippy `pedantic` warnings sit in `[workspace.lints]`.
- **No `unwrap()`/`expect()`** outside tests and boot-time config.
- **Bun** remains the package manager for the Next.js side.
- **Destructive ops** (dropping tables, flushing Redis wholesale) are never part of a step. The cutover cache flush deletes only the namespaces listed in §5, through `anticloud-cli cache flush`.

## 9. Working agreement (per agent action)

1. Implement only that step's deliverables.
2. Check the step's acceptance criteria.
3. Tick the matching line in `PROGRESS.md` → *Rust Migration*.
4. Commit and push to `main` per the repository commit rules.
5. The user runs `cargo sqlx migrate`, `prisma db pull/generate` and any deploy commands themselves.
