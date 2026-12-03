# Test suite

One command runs everything and ends with a single report:

```bash
cp .env.test.example .env.test   # once; set BETTER_AUTH_SECRET and CRON_SECRET
bunx playwright install chromium # once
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
| 3 | schema      | `prisma generate`, `prisma db push` (non-destructive), full-text search  |
| 4 | unit        | Vitest `unit`: pure `lib/` logic, no I/O                                  |
| 5 | integration | Vitest `integration`: server actions, route handlers, lib modules on the REAL services |
| 6 | components  | Vitest `components`: client components in jsdom + Testing Library        |
| 7 | build       | `next build` (standalone, production)                                     |
| 8 | e2e         | Playwright: standalone server + background worker, real browser          |

Flags: `--only=unit,integration,components,e2e`, `--filter=<path part>`,
`--grep=<test name>`, `--no-services`, `--no-build`, `--coverage`, `--down`.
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

## Running several suites side by side

Several checkouts can share one set of test containers: give each its own
`.env.test` with a distinct database (`anticloud_<name>_test`), Redis DB index
(`redis://localhost:56379/<n>`), bucket (`anticloud-<name>-test`) and
`E2E_PORT`/`APP_URL`, start the services once (`bun run test:services:up`) and
run with `--no-services`.
