# Test suite

One command runs everything and ends with a single report:

```bash
cp .env.test.example .env.test   # once; set BETTER_AUTH_SECRET and CRON_SECRET
bun run test
```

`scripts/test-runner.ts` runs the sections below in order, keeps going when one
fails, and writes `test-results/REPORT.md` (+ `report.json`). Every failure in
the report has a `re-run:` command that executes only that test — fix, re-run,
repeat.

| # | Section     | What                                                                      |
|---|-------------|---------------------------------------------------------------------------|
| 1 | preflight   | `.env.test` exists and targets test-only resources (`*_test` DB, `*test*` bucket) |
| 2 | services    | `docker compose -f docker-compose.test.yml up --wait` (Postgres, Redis, MinIO on tmpfs) |
| 3 | schema      | `prisma generate`, `anticloud-cli db migrate` in the one-shot `anticloud-migrate` container |
| 4 | unit        | Vitest `unit`: pure `lib/` logic, no I/O                                  |
| 5 | integration | Vitest `integration`: server actions, route handlers, lib modules on the REAL services |
| 6 | components  | Vitest `components`: client components in jsdom + Testing Library        |
| 7 | build       | production images of the e2e stack: Rust migrate/api/worker, then the Next.js web server |
| 8 | e2e         | Playwright on the host, real browser, against Caddy + web + Rust API + worker in Docker |

Flags: `--only=unit,integration,components,e2e`, `--filter=<path part>`,
`--grep=<test name>`, `--no-services`, `--no-build`, `--coverage`, `--down`.
`--no-build` reuses the images of an earlier run. The first build compiles the
Rust workspace in release mode; later ones only recompile what changed.
Shortcuts: `bun run test:unit`, `test:integration`, `test:components`,
`test:e2e`, `test:watch`, `test:services:up`, `test:services:down`.

## Layout

```
tests/
  setup/        env loading + guards, schema prep, Next.js runtime shims, per-project setup
  helpers/      shared helpers (import from "../../helpers")
  unit/         mirrors lib/            e.g. tests/unit/lib/format.test.ts
  integration/  actions/, api/, lib/    e.g. tests/integration/actions/stars.test.ts
  components/   mirrors components/     e.g. tests/components/sort-select.test.tsx
  e2e/          one folder per workflow e.g. tests/e2e/auth/sign-in.spec.ts
```

## Rules

- **No fake data, no stubbed services.** Integration tests create real users
  through Better-Auth (`createUser`), upload real bytes through the upload
  route (`uploadFile`) and assert against the real database / bucket. The only
  shims are the request-scoped Next.js APIs that do not exist outside the
  server (`next/headers`, `next/cache`, `next/navigation`), see
  `tests/setup/next-mocks.ts`.
- **Isolation.** Each integration file starts from an empty database, Redis
  and bucket (`resetState()` in `beforeAll`); each test starts anonymous. Use
  `actAs(user)` / `actAsAnonymous()` to switch caller. Files run serially.
- **Server actions** return `ActionResult`; assert with `expectOk(result)` /
  `expectErr(result, "FORBIDDEN")`.
- **Route handlers**: `callRoute(GET, { path, params, json | form | body, headers })`.
  Mutating `/api/*` calls must send a same-app `origin` (already set by default).
- **Components**: test behaviour through roles/labels (`getByRole`,
  `getByLabelText`), drive with `userEvent`. Server actions imported by a
  component are the network boundary and may be replaced with `vi.mock` in
  component tests only. Router state: `routerMock`, `navigationState`.
- **E2E**: import `test`/`expect` from `tests/e2e/support/fixtures`. Default page
  is signed in as `alice`; `test.use({ storageState: storageStateFor("admin") })`
  switches account; `pageAs("bob")` opens a second signed-in browser. Seeded
  accounts: `admin` (SUPERADMIN), `alice`, `bob` (VIEWER). Each spec creates the
  files it needs through the UI or the app's own HTTP API.
- Name tests by behaviour (`"refuses to star a private file the caller cannot read"`),
  cover the happy path, validation, authorization and edge cases.

## The e2e stack

The `e2e` profile of `docker-compose.test.yml` is the production topology on the
test services: `docker/caddy/Caddyfile` on `localhost:3100`, the `runner` image of
the root `Dockerfile`, `anticloud-api` and `anticloud-worker-rs`. Its settings are
`.env.test` with the endpoints replaced by container names. `bun run test:e2e`
builds and starts it, waits until every container is healthy, and stops the
containers it started. When a spec fails, the container logs are in
`test-results/e2e-stack.log`.

To iterate on single specs, keep the stack running:

```bash
docker compose --env-file .env.test -f docker-compose.test.yml up -d --wait
docker compose --env-file .env.test -f docker-compose.test.yml --profile e2e up -d --build --wait
bun run test --only=e2e --no-services --no-build --filter=sharing
```

Sign-in and sign-up are rate-limited per client address, which the gateway takes
from `X-Forwarded-For` only when it is not a private address: use
`anonymousContext()` / `clientIp()` from `tests/e2e/support/e2e-helpers.ts`.

## Running several suites side by side

Two suites must never share a database, so give each checkout its own copy of the
services: in its `.env.test` set `COMPOSE_PROJECT_NAME` and `TEST_PG_PORT`,
`TEST_REDIS_PORT`, `TEST_S3_PORT`, `TEST_S3_CONSOLE_PORT` and `E2E_PORT`, and use the
same ports in `DATABASE_URL`, `REDIS_URL`, `MINIO_PORT`, `APP_URL` and
`BETTER_AUTH_URL`.
