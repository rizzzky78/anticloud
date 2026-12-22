# HTTP shadow-diff parity harness (gate G4)

`RUST_MIGRATION.md` R13.1. It replays one recorded request set against two deployments, then compares, per request:
- the status;
- the error `code`;
- the security and content headers;
- the normalised body.

It runs against two deployments: **A**, the last pre-R12 TS build, and **B**, the Rust stack. Each runs on its own copy of the same database and bucket snapshot. Every difference must be either fixed or listed, with a reason, in `accepted-diffs.json`.

Bun only, no extra dependencies. `@prisma/client` and `@prisma/adapter-pg`, already installed, are used for fixture discovery.

## What is compared

Components only talk to two surfaces, so the set exercises both:

- **Raw HTTP** for the routes both stacks serve at the same path: `app/api/**` before R12, and Rust behind Caddy after it. That covers file bytes and ranges, permanent links, versions, listings, uploads/replace/bulk, avatars, SSE headers, `/api/s/*`, metrics, cron and job downloads.
- **Server actions** (`actions/*.ts`). Every export keeps its name and `ActionResult` on both builds, and the R12 versions are wrappers over `/api/v1/*`. The harness posts the action the way the browser does (`Next-Action` header, JSON args) and decodes the RSC reply back into the `ActionResult`.
- **Better-Auth sign-in** edge cases: a disabled account, a wrong password, and the account the run creates.

That is about 420 requests: 35 reads × 5 roles, the shared HTTP routes, validation, signed-out, forbidden and missing-target edges, and mutation chains. Creates save their per-target ids (`save` → `{{saved.x}}`), so update, revoke and delete work on both targets. Roles are seed accounts from `scripts/seed.ts`:

| Role | Username |
|---|---|
| superadmin | raka |
| admin | sinta.dewi |
| viewer | nadia.rahman |
| guest | lina.chen |
| (disabled) | oliver.grant |
| anon | none |

`out/coverage.md` lists every Rust operation in `backend/openapi.json` that the set does not exercise. Those are mostly RSC page-data endpoints and Rust-only health/ops routes, since pages are covered by the E2E gate (G5).

## Local run

`stack.ts` does everything below on one machine, with the containers in `docker-compose.yml` (project `anticloud-parity`): a seeded snapshot, two slots with their own database, Redis and MinIO, and the action manifests. No worker runs on either side, so jobs stay queued on both.

Build the images once: the TypeScript build from its commit, and the Rust stack from the current checkout.

```
git archive e2aeced | docker build --target runner -t anticloud-parity-ts -
```
```
docker compose --env-file .env.test -f docker-compose.test.yml --profile e2e build
```

Then:

| Command | Does |
|---|---|
| `bun tests/parity/stack.ts snapshot` | Seeds a fresh database and bucket, keeps them as the snapshot, records the request set |
| `bun tests/parity/stack.ts self-check` | Restores the snapshot, replays TS against TS, expects 0 diffs |
| `bun tests/parity/stack.ts replay` | Restores the snapshot, replays TS against Rust, expects 0 unexplained diffs |
| `bun tests/parity/stack.ts down` | Removes the containers and their volumes |

The seed downloads its media into `.seed-cache/` on the first run. The secrets are random and live in `.env.parity` (gitignored). The two sections below describe the same steps for deployments you manage yourself.

## Prerequisites

1. **Snapshot:** one `pg_dump` of a seeded database (`bun run scripts/seed.ts --reset` with a known `SEED_PASSWORD`) and one copy of its bucket. Restore them twice: DB A + bucket A, DB B + bucket B. Each target also needs its own Redis, because sessions and throttles must not be shared.
2. **Target A:** the pre-R12 TS build, commit `e2aeced` (main just before the first wave-5 / R12.2 merge), on DB A.
3. **Target B:** the Rust stack (Caddy gateway + web + api + worker-rs) on DB B, with the same `BETTER_AUTH_SECRET`, `CRON_SECRET` and env as A.
4. **Action manifests:** copy each web build's manifest out of its container. This works for both targets:
   ```
   docker compose cp anticloud-production:/app/.next/server/server-reference-manifest.json tests/parity/a.manifest.json
   ```
   Do the same for B into `tests/parity/b.manifest.json`. Adjust the service name and `/app` path to your compose file. `*.manifest.json` is gitignored.

## Run

Use PowerShell or bash; set the variables in your shell or a local, untracked env file.

| Variable | Used by | Meaning |
|---|---|---|
| `PARITY_DATABASE_URL` | record | A snapshot copy, read-only `SELECT`s by seed names, **before** any replay |
| `PARITY_BETTER_AUTH_SECRET` | record | Optional. The snapshot's `BETTER_AUTH_SECRET`, to rebuild URL tokens of nonce share links; without it those entries are skipped |
| `PARITY_A_URL`, `PARITY_B_URL` | replay | Public base URLs, e.g. `http://staging-ts:3070`, `http://staging-rust:3070` |
| `PARITY_A_MANIFEST`, `PARITY_B_MANIFEST` | replay | Paths to the copied manifests |
| `PARITY_A_ORIGINS`, `PARITY_B_ORIGINS` | replay | Optional, comma-separated. Other origins that appear in bodies (each target's `APP_URL` if it differs from the base URL) |
| `SEED_PASSWORD` | replay | The seed accounts' shared password |
| `PARITY_CRON_SECRET` | replay | Optional. `CRON_SECRET`, for the authorised metrics/cron entries |
| `PARITY_DELAY_MS`, `PARITY_TIMEOUT_MS` | replay | Optional pacing (default 0) and per-request timeout (default 30000) |

```
bun tests/parity/self-test.ts
```
```
bun tests/parity/record.ts
```
```
bun tests/parity/replay.ts --self-check
```
```
bun tests/parity/replay.ts
```

1. **`self-test.ts`**: an offline check of the decoder, masking and diff rules. No servers needed.
2. **`record.ts`**: writes `out/requests.json` and `out/coverage.md`.
3. **`replay.ts --self-check`**: the R13.1 acceptance. Point A and B at **two identical TS deployments** (both `e2aeced`, both on fresh snapshot copies) and expect `0 diffs`. Accepted rules are ignored in this mode.
4. **`replay.ts`**: the G4 run, TS (A) against Rust (B), on fresh snapshot copies. Restore the copies before every run, because the set mutates.

`--only "<glob>"` replays a subset, e.g. `--only "share**"`. The glob syntax is described under Accepted diffs. `--set <path>` replays another recorded set.

The replayer exits with code 1 when any diff is unexplained, or with `--self-check` when there is any diff at all.

## Output (`tests/parity/out/`, gitignored)

- `report.md`: three sections:
  - unexplained diffs;
  - accepted diffs, each with its reason and source;
  - accepted rules that matched nothing (stale rules, or contract notes that are not expected to fire).
- `report.json`: the same data, machine-readable.
- `captures-a.json`, `captures-b.json`: every raw capture, for digging into a diff.

## Masking rules (`lib/mask.ts`)

Masks only apply when the two raw values differ, and only hide spans where both sides hold the same kind of value:

- Each target's origin becomes `<origin>`. Share and permanent URL tokens (`/s/…`, `/p/…`) become `<token>`.
- uuid, cuid1 (Prisma), cuid2 (Rust) and Better-Auth ids become `<id>`. Wrong-row bugs still show up in the row's other fields.
- Timestamps inside the replay window (±1 min) become `<ts>`. Older timestamps are compared as canonical instants, so `…Z` and `….000Z` are equal, but a shifted time is a diff.
- Keys `token`, `tokenNonce`, `permanentUrlToken`, `requestId`, `nonce`, `digest`, `etag`, `key` and `*Key` are compared by presence only.
- Headers:
  - `content-type` ignores case and spaces;
  - `cache-control` and `permissions-policy` directives are sorted;
  - `retry-after` is compared by presence only;
  - CSP nonces become `<n>`;
  - `Set-Cookie` compares the name and attributes; the value and `Expires` are masked.
- `/api/metrics` is compared by metric names, types and labels, not sample values.
- Rendered HTML (a page redirect target) is compared by status and headers only.
- ZIP downloads are compared by entry name, size and CRC-32. The raw bytes hold the time the archive was built.
- A body without `Content-Type` is compared as text when it is UTF-8, otherwise by digest.
- Lists the TypeScript build returned without a defined order (tags of search results, user search) are sorted first.
- A request that fails to send on both targets is a diff, not a match.

Compared headers: `content-type`, `content-disposition`, `content-range`, `accept-ranges`, `cache-control`, `x-content-type-options`, `content-security-policy`, `referrer-policy`, `x-robots-tag`, `x-frame-options`, `cross-origin-resource-policy`, `cross-origin-opener-policy`, `strict-transport-security`, `permissions-policy`, `location`, `retry-after`, `www-authenticate` and `set-cookie`.

## Accepted diffs (`accepted-diffs.json`)

Each rule has these fields:
- `entry`: a glob over entry ids (`<area>.<what>#<role>`);
- `field`: `status`, `code`, `transport`, `header:<name>` or `body`;
- `path` (optional): a JSON path such as `$.data[*].email`;
- `a` / `b` (optional): exact values the two sides must hold;
- `reason`;
- `source`: where the change was decided.

Glob syntax: `*` matches within a segment, `**` across segments, and `[*]` any array index.

It starts out with the intended contract changes from the W4-A, W4-D and W5 hand-over notes:
- search results without email or role;
- sign-out of a deleted account;
- zod validation before the session check;
- the Drive 404 contract and the `?removeCopy=` unlink parameter;
- post-commit bridge failures.

Add a rule only for an intended change, and list each accepted diff in the R13.2 step PR.

## Caveats

- The two targets must see the same sequence. Run nothing else against them during a replay, and keep their workers idle or equally loaded. Job-dependent entries (bulk archive, compress, rescan) only compare the queued response.
- Throttles: the `/api/s/*` token-route limit and sign-in limits are per client address. If both sides answer 429 together, raise `PARITY_DELAY_MS`. If only one side does, it is a real diff.
- Email (`shareByEmail`, OTP) is only exercised through validation and "not an OTP link" paths, so no mail is sent.
- Server-action ids are read from each build's manifest. If a manifest entry lacks `filename`/`exportedName` (not a Next 16 production build), `replay.ts` stops and says so.
