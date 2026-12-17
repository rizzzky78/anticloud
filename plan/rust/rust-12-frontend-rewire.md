# R12 — Next.js Rewiring (App Client)

**Goal:** Next.js stops touching Postgres (except Better-Auth's adapter), MinIO and the job queue. Pages and server actions get their data from the Rust API through one typed client. **Components do not change:** `actions/*` keep their exported names, inputs and `ActionResult` shapes, and byte URLs keep their paths.

**Depends on:** R8, R11 **Unlocks:** R13

> ⚠️ From the first commit of this phase, `main` needs the Rust stack to run. R12.1 adds a deploy guard first (README §7).

## 1. Client architecture

```
RSC page / server action ──► lib/api/client.ts (openapi-fetch, server-only)
                                 baseUrl   = env.RUST_API_URL (internal, bypasses Caddy)
                                 headers   = cookie (from next/headers), X-Client-IP, X-Internal-Secret, x-request-id
                                 response  = typed DTO | ApiError → AppError (same codes)
                                 Set-Cookie from Rust → relayed with cookies().set() (actions only)
Client components ──► unchanged: call server actions, or same-origin byte URLs through Caddy
```

- `lib/api/schema.d.ts` is **generated** (`bunx openapi-typescript backend/openapi.json -o lib/api/schema.d.ts`) and never hand-edited. New dev deps: `openapi-typescript`; new dep: `openapi-fetch` (about 6 kB, server-only use).
- `lib/api/client.ts` exports `api` (the configured client) and `call<T>(promise) → T` that throws `AppError`. It is `import "server-only"`.
- **Cookie relay:** the endpoints that set cookies (`/api/v1/files/:id/unlock`, `/api/s/:token/open`) are called from server actions. `client.ts` parses Rust's `Set-Cookie` and re-issues it via `cookies().set` with identical attributes.
- `actions/*.ts` become thin wrappers: `"use server"` → validate cheaply (Zod schemas stay as a UX-side first pass; Rust re-validates) → `api.POST(...)` → `revalidatePath` exactly as today → `ActionResult`.

## 2. What stays in Next.js (TS)

`lib/auth.ts`, `lib/auth-client.ts`, `lib/auth-context.ts` (`getCurrentUser` for page gating; it keeps sliding session expiry), `lib/db.ts` (Better-Auth adapter only), `lib/redis.ts` (Better-Auth secondary storage + throttle), `lib/rate-limit.ts` (`isThrottled`/`recordFailure` used by auth), `lib/audit.ts` (auth events only), `lib/client-ip.ts` (now reads Caddy's `X-Client-IP`), `lib/env.ts` (trimmed to web vars), `lib/password-policy.ts`, `lib/result.ts`, `lib/format.ts`, `lib/utils.ts`, `lib/theme-palettes.ts`, `lib/view-preferences.ts`, `lib/upload-queue.ts` (client), `lib/preview-kind.ts` (client UI), `lib/ui-access.ts`, the internal auth bridge (R2.2), `scripts/create-superadmin.ts`, `scripts/seed.ts`.

## 3. What gets deleted (after its replacement is wired)

`worker.ts`; `app/api/**` except `app/api/auth/[...all]` and `app/api/internal/auth/*`; and the server-side `lib/*` modules ported in R3–R11: `permissions`, `folders`, `file-access`, `with-permission`, `file-list`, `file-meta`, `file-password`, `file-sniff`, `storage`, `checksum`, `compression`, `zip-stream`, `zip-names`, `versions`, `duplicates`, `quota`, `tags`, `search`, `notify`, `realtime`, `shares`, `share-links`, `share-folders`, `email`, `jobs`, `maintenance`, `thumbnails`, `thumbnail-renderers`, `clamav`, `scan`, `scan-job`, `google-drive`, `cache`, `paths` (server parts), `content-headers`, `request-origin`, `secure-compare` (kept only if the bridge still uses `hasBearerSecret`).
npm deps removed: `minio`, `sharp`, `archiver`, `@types/archiver`, `nodemailer`, `@types/nodemailer`, `@googleapis/drive`. **Kept:** `ioredis`, `@prisma/client`, `@prisma/adapter-pg`, `prisma`, `better-auth`, `zod`, `qrcode` (if used client-side for share QR).

## 4. Steps (agent actions)

### R12.1 — Deploy guard + generated client
- `deploy.sh` refuses to run unless `docker-compose.yml` has the `anticloud-gateway`, `anticloud-api` and `anticloud-worker-rs` services enabled (profile removed in R13). `anticloud-cli openapi > backend/openapi.json`; `lib/api/schema.d.ts`; `lib/api/client.ts` per §1; `RUST_API_URL` added to `lib/env.ts`.
- **Accept:** a type error appears in TS when a Rust DTO field is renamed and the schema is regenerated (contract enforced at compile time).

### R12.2 — Server actions → wrappers
- Each file in `actions/` rewritten as wrappers (one file per commit), keeping exports, signatures, `ActionResult` and `revalidatePath` calls.
- **Accept:** `tests/components/**` still pass with no component change; `grep -rn "@/lib/db\|@/lib/storage\|@/lib/jobs" actions/` returns nothing.

### R12.3 — RSC pages → API
- Every page/layout importing server `lib/*` (31× `auth-context`, 19× `db`, 7× `file-list`, 7× `permissions`, …) switches to `api` calls. `auth-context` stays for gating. `app/(app)/storage/page.tsx` raw SQL → `GET /api/v1/storage/summary`.
- **Accept:** `grep -rln "@/lib/db" app/ components/` lists only auth-bridge files; each page renders with the Rust stack up (verified in R13's e2e run).

### R12.4 — `proxy.ts` slimming
- Remove what Rust now owns (CSRF for `/api/*`, app-only content gate, token-route throttle, request counting for API paths). Keep: CSP nonce, page auth redirects, `/api/internal/*` refusal, `X-Client-IP` passthrough (no longer computed: Caddy sets it). Matcher keeps excluding nothing upload-related (uploads no longer reach Next).
- **Accept:** pages still get a nonce CSP; a request to `/api/files/x` never reaches Next.js under Caddy.

### R12.5 — Delete the TS backend
- §3 deletions and dependency removal (`bun remove …`), `Dockerfile` drops the `worker` target, `tests/integration/**` for deleted libs removed (their Rust counterparts exist since R3–R11).
- **Accept:** `bun run build` succeeds (the user runs it); no file imports a deleted module.

## 5. Risks & ceilings

- **Double validation drift** (Zod in the wrapper vs `validator` in Rust): Rust is authoritative. Wrapper schemas only shape the UX message. If they disagree, the Rust error is returned as-is.
- **Extra hop for RSC data** (Next → Rust over the docker network, typically < 1 ms) is accepted. Byte routes skip it entirely through Caddy.
