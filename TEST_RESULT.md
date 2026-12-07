# Test Result Report — anticloud

| Field | Value |
|---|---|
| Report ID | TR-2026-12-07-01 |
| System under test | anticloud `0.1.0`, branch `main`, base commit `59ca753` + working-tree changes listed in §8 |
| Test campaign | Regression after 20 feature commits (`926a84c`…`59ca753`) landed since the last green run (2026-12-05) |
| Execution date | 2026-12-07, 09:43 – 11:10 UTC (16:43 – 18:10 WIB) |
| Entry point | `bun run test` → `scripts/test-runner.ts` (single command, all suites) |
| Execution host | Local workstation, disposable Docker services |
| **Final verdict** | **PASSED — 2,201 / 2,201 tests, 0 failed, 0 skipped, 0 flaky** |

---

## 1. Executive summary

The full suite was re-run against the current tip of `main`. The first iteration failed **67** tests and could not run the e2e suite at all (**87 skipped**). Over five iterations, every failure was traced to a root cause and fixed. The final run was a clean single execution of all four suites:

| Suite | Files | Tests | Passed | Failed | Skipped | Duration |
|---|---:|---:|---:|---:|---:|---:|
| Unit (Vitest, node) | 28 | 842 | 842 | 0 | 0 | 6.3 s |
| Integration (Vitest, real Postgres/Redis/MinIO) | 47 | 575 | 575 | 0 | 0 | 232.5 s |
| Components (Vitest, jsdom + Testing Library) | 60 | 694 | 694 | 0 | 0 | 74.4 s |
| End-to-end (Playwright, Chromium, production build) | 11 | 90 | 90 | 0 | 0 | 326.0 s |
| **Total** | **146** | **2,201** | **2,201** | **0** | **0** | **11 min 33 s** wall |

Key outcomes:

- **One product defect found and fixed (D-10, severity High).** Uploads and file replaces shared one rate-limit bucket with different ceilings (300/min and 20/min). After a folder upload of more than 20 files, the user couldn't replace any file for up to a minute ("Too many uploads"). An earlier e2e "dropped click" retry loop had hidden this bug; the loop has been removed.
- **Two test-infrastructure defects fixed that could corrupt other runs (D-05, D-06).** A Playwright browser-revision mismatch skipped the whole e2e suite. An e2e background worker left orphaned on Windows drained the test job queue and broke 13 integration tests in the next run.
- **One weakened assertion restored (D-07).** After the app-only file gate shipped, a password-lock e2e assertion (`status != 200`) passed only because of the gate's 403. It now asserts the real lock response (404).
- **The suite grew by 25 tests (2,176 → 2,201),** covering features that had no tests: isolated folders, dedicated-folder settings, view preferences, infinite scroll, the app-only file gate, settings sections, the slide viewer and the rate-limit separation.

---

## 2. Scope

### 2.1 In scope

All four suites wired into `scripts/test-runner.ts`, unchanged in structure:

| Section | What it does |
|---|---|
| 1 preflight | Loads `.env.test`; refuses DB names not ending in `_test` and buckets without `test` |
| 2 services | `docker compose -f docker-compose.test.yml up -d --wait` + MinIO readiness poll |
| 3 schema | `prisma generate`, non-destructive `db push`, full-text-search setup |
| 4 unit | Vitest project `unit` |
| 5 integration | Vitest project `integration` (serial, real backing services) |
| 6 components | Vitest project `components` (jsdom) |
| 7 build | `next build` (production standalone) |
| 8 e2e | Playwright against `next start` (standalone, Bun) + the real background worker |

### 2.2 Changes under test (since last green run)

`926a84c` theme palettes · `506b3ed` palette pre-paint · `bf5eeca`/`2a8c0c1` palette picker · `f042ee4` seed · `ece01de` office/full-screen previews + **app-only file access** · `a00f933` **dedicated & isolated folders, infinite scroll**, settings redesign · `d303895` placeholders · `e45f45d` media player · `525a89f` capped lists · `8bee53e` **persisted list/grid + date-merge (zustand)** · `cdedf8f` theme fixes · `cdf8203` sticky headers · `c467116` extension badges · `f7ca51b`/`f979f86`/`5f22f5a` **slide viewer** · `be318d6`/`59ca753` deploy · `9431198` **background parallel upload queue + tray**.

### 2.3 Out of scope

- Remote/VPS services (the tests ran against disposable local containers only).
- Cross-browser e2e (Chromium only, as configured).
- Load/performance testing and coverage-percentage targets (`--coverage` wasn't requested).
- Optional integrations (Google Drive OAuth, SMTP/Resend) — disabled in `.env.test` by design.

---

## 3. Test environment & parameters

### 3.1 Host

| Item | Value |
|---|---|
| OS | Windows 11 Pro 10.0.26200 (x86_64), Git Bash / PowerShell 5.1 |
| CPU | 12 logical cores |
| Runtime | Bun 1.4.4 (runner, server, worker); Node.js 26.13.1 (Vitest workers) |
| Docker | Docker Desktop, Engine 29.9.3 |
| Browser | Chrome for Testing 159.0.8154.6 (Playwright chromium / headless-shell rev **1255**) |

### 3.2 Toolchain (installed versions)

| Package | Version | Package | Version |
|---|---|---|---|
| vitest | 5.1.2 | next | 16.2.6 |
| @playwright/test | 1.65.2 | react / react-dom | 19.2.4 |
| jsdom | 31.0.1 | prisma / @prisma/client | 7.8.0 |
| @testing-library/react | 16.3.3 | better-auth | ^1.6.16 |
| @testing-library/user-event | ^14.6.14 | zustand | ^5.1.0 |

### 3.3 Backing services (`docker-compose.test.yml`, project `anticloud-test`, all data on tmpfs)

| Service | Image | Host port | Notes |
|---|---|---|---|
| PostgreSQL | `postgres:17-alpine` (`f9cf3e1f0066`) | 55432 | DB `anticloud_test` |
| Redis | `redis:7.4-alpine` (`7f7d30b7fdd0`) | 56379 | `--save "" --appendonly no`, DB 0 |
| MinIO | `cgr.dev/chainguard/minio:latest` (`0e37bf3b452d`) | 59000 / 59001 | bucket `anticloud-test` |

Ports are offset from the dev stack, so the suite runs alongside the running `anticloud-production`, `anticloud-worker` and `anticloud-local-*` containers without touching them.

### 3.4 Test configuration parameters

| Parameter | Value | Source |
|---|---|---|
| `NODE_ENV` | `test` (suites) / `production` (e2e server + worker) | `.env.test`, `playwright.config.ts` |
| `APP_URL` / `E2E_PORT` | `http://localhost:3100` / `3100` | `.env.test` |
| `DATABASE_URL` | `postgresql://***@localhost:55432/anticloud_test` | `.env.test` (credentials redacted) |
| `REDIS_URL` | `redis://localhost:56379/0` | `.env.test` |
| `MINIO_*` | `localhost:59000`, SSL off, bucket `anticloud-test` | `.env.test` |
| Vitest `restoreMocks` | `true` | `vitest.config.mts` |
| Integration parallelism | `fileParallelism: false`, `maxWorkers: 1` (one real DB) | `vitest.config.mts` |
| Integration timeouts | test 30 s, hook 60 s | `vitest.config.mts` |
| Unit / components parallelism | Vitest default (file-parallel) | `vitest.config.mts` |
| Playwright workers / `fullyParallel` | 1 / `false` (shared DB) | `playwright.config.ts` |
| Playwright retries | `0` locally (`1` on CI) — **no retries were used** | `playwright.config.ts` |
| Playwright timeouts | test 60 s, `expect` 10 s, webServer 600 s | `playwright.config.ts` |
| Playwright artifacts | trace/video retain-on-failure, screenshot only-on-failure | `playwright.config.ts` |
| Playwright projects | `setup` (`auth.setup.ts`) → `chromium` (Desktop Chrome) | `playwright.config.ts` |
| Runner flags (final run) | none (full run: services + schema + 4 suites + build) | `bun run test` |

---

## 4. Methodology

1. **Single entry point, all suites, every iteration.** Each full iteration used `bun run test`. It never stops at a failing section, and it writes `test-results/REPORT.md` and `test-results/report.json`. The JSON from each iteration was archived for this report.
2. **Root-cause before fix.** Each failure was reproduced, then classified as *test drift* (an intentional product change that left a stale test), *harness defect*, *environment defect* or *product defect*. Product source was changed only for a confirmed product defect (D-10).
3. **Intended behaviour wins.** When a feature commit changed behaviour on purpose (copy, a11y names, layout, routing), the test was updated to assert the new contract. Changes found this way usually also got new tests.
4. **No weakening.** Assertions were kept exact. Retries, sleeps and `force` clicks weren't added, and one existing retry loop (D-10) and one `force: true` click (avatar removal) were removed. Brittle queries (`getByTitle`, CSS text) were replaced with role/name queries where the UI now exposes them.
5. **Targeted re-runs between full runs** (`vitest run <file>`, `--only=<suite> --filter=…`) kept the loop fast. A final full clean run is the acceptance gate.

---

## 5. Iteration log

| # | Started (UTC) | Command | Total | Passed | Failed | Skipped | Verdict |
|---|---|---|---:|---:|---:|---:|---|
| 1 | 09:43:22 | `bun run test` | 2,176 | 2,022 | 67 | 87 | FAILED |
| 2 | 10:01:37 | `bun run test` | 2,198 | 2,157 | 41 | 0 | FAILED |
| 3 | 10:40:05 | `bun run test --only=e2e --no-build` | 90 | 88 | 2 | 0 | FAILED |
| 4 | 10:47:09 | `bun run test` | 2,201 | 2,200 | 1 | 0 | FAILED |
| **5** | **10:58:41** | **`bun run test`** | **2,201** | **2,201** | **0** | **0** | **PASSED** |

### Section matrix (status / duration)

| Section | It. 1 | It. 2 | It. 3 | It. 4 | It. 5 |
|---|---|---|---|---|---|
| preflight | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s |
| services | ✓ 5.2 s | ✓ 1.1 s | ✓ 0.9 s | ✓ 1.0 s | ✓ 1.1 s |
| schema | ✓ 8.8 s | ✓ 5.9 s | ✓ 3.8 s | ✓ 3.9 s | ✓ 4.8 s |
| unit | ✗ 7.3 s (836/837) | ✓ 6.2 s (842) | – | ✓ 4.3 s (842) | ✓ 6.3 s (842) |
| integration | ✗ 249.4 s (571/573) | ✗ 273.6 s (561/574) | – | ✗ 219.4 s (574/575) | ✓ 232.5 s (575) |
| components | ✗ 77.3 s (615/678) | ✓ 91.0 s (694) | – | ✓ 79.9 s (694) | ✓ 74.4 s (694) |
| build | ✓ 56.8 s | ✓ 55.4 s | skipped (`--no-build`) | ✓ 50.3 s | ✓ 47.9 s |
| e2e | ✗ 27.5 s (0/88, 87 not run) | ✗ 1,493.2 s (60/88) | ✗ 293.7 s (88/90) | ✓ 295.7 s (90) | ✓ 326.0 s (90) |

> In iteration 2, e2e took 1,493 s because 28 specs each ran to their full 60–180 s timeout. With the drift fixed, e2e runs in about 5 minutes.

### 5.1 Iteration 1 — baseline on `59ca753`

67 failures in 11 files, plus the whole e2e suite blocked:

| Suite | File | Failed | Defect |
|---|---|---:|---|
| unit | `tests/unit/lib/permissions.test.ts` | 1 | D-01 |
| integration | `tests/integration/files/lib/folders-access.test.ts` | 2 | D-01 |
| components | `tests/components/file-detail-client.test.tsx` | 31 | D-02 (+ D-04 for 2) |
| components | `tests/components/folder-toolbar.test.tsx` | 8 | D-03 |
| components | `tests/components/google-drive-settings.test.tsx` | 7 | D-04 |
| components | `tests/components/app-navigation.test.tsx` | 6 | D-04 |
| components | `tests/components/avatar-uploader.test.tsx` | 6 | D-04 |
| components | `tests/components/account-security.test.tsx` | 3 | D-04 |
| components | `tests/components/app/(app)/trash/trash-client.test.tsx` | 1 | D-04 |
| components | `tests/components/file-list.test.tsx` | 1 | D-04 (state leak) |
| e2e | `tests/e2e/auth.setup.ts` (+87 dependants not run) | 1 | D-05 |

### 5.2 Iteration 2 — after unit/integration/component fixes

Unit and components fully green. 41 failures:

- **13 integration failures** in 6 files (`lib/jobs`, `versions-compress-jobs`, `bulk-download`, `download` previews, `thumbnails-compression`, `api/routes` metrics). Jobs disappeared from `job:queue`, and a real WebP thumbnail appeared where the test expected its stub bytes. → **D-06**, an orphaned e2e worker from iteration 1 consuming the test queue.
- **28 e2e failures.** This was the first time e2e actually ran against the 20 new commits:

| Cause | Tests | Defect |
|---|---:|---|
| Settings split into `?tab=` sections | 13 | D-08 |
| App-only file gate refuses `APIRequestContext` | 9 | D-07 |
| Section checkbox renamed ("Select all **loaded** files…") | 3 | D-09 |
| Background upload queue + folder-picker combobox | 2 | D-09 |
| Pagination replaced by infinite scroll | 1 | D-09 |

### 5.3 Iteration 3 — e2e only (reusing the iteration-2 build)

88/90. The two remaining failures:

- `browse.spec.ts` "uploads a public, password-protected file that expires": clicking a file now opens the slide viewer → **D-11**.
- `detail.spec.ts` "replaces the content, then restores…": the page snapshot showed a **"Too many uploads"** toast → **D-10** (product defect).

### 5.4 Iteration 4 — after the D-10 product fix (fresh build)

2,200/2,201. Unit, components and e2e (90/90) green. The single failure was the new D-10 regression test itself: its expected count ignored the setup upload → **D-12**.

### 5.5 Iteration 5 — final acceptance run

**2,201/2,201 passed, 0 skipped, no retries.** The five slowest e2e tests: 2FA enable + TOTP sign-in 14.8 s · folder create/rename/delete 10.1 s · admin disable/enable 9.5 s · tags 9.2 s · bulk ZIP via worker 8.5 s.

The expected `ERROR [Better Auth]: Invalid password` / `User not found` log lines come from negative-path tests (wrong password, unknown user, throttling) and aren't failures.

---

## 6. Defect log

Severity: **High** = wrong product behaviour, or corrupts other test runs · **Medium** = blocks a suite or hides coverage · **Low** = stale test or test only.

| ID | Type | Severity | Summary | Root cause | Resolution | Verified |
|---|---|---|---|---|---|---|
| D-01 | Test drift | Low | `accessibleFilesSql(null)` and `folderGrantForPath` assertions failed | `a00f933` added an isolation `NOT EXISTS` clause and a `blocked` field | Updated assertions. Added unit tests for the anonymous isolation gate and the per-role membership exemptions, plus an integration test for the isolated subtree (owner / dedicated / sharee / expired share / global ADMIN / SUPERADMIN / sibling-prefix `/vaulted`) | It. 2 |
| D-02 | Harness defect | Medium | 31 `FileDetailClient` tests crashed: "`Tooltip` must be used within `TooltipProvider`" | `FilePreviewActions` uses a bare `<Tooltip>` and relies on the provider in `app/layout.tsx`, which the test render helper lacked | `setup()` now wraps every render in the same app-root `TooltipProvider` (a caller's own `wrapper` is nested inside) | It. 2 |
| D-03 | Test drift | Low | 8 `FolderToolbar` tests: "No `getFolderInfo` export on the mock" | Toolbar now loads dedication/isolation info | Mock completed (`getFolderInfo`, `configureFolder`). Added 6 tests: badges, isolated-subfolder badge, no fetch at root, Dedicated settings hidden without `canConfigure`, save prefilled settings + reload, failed save | It. 2 |
| D-04 | Test drift / harness | Low | 25 component failures from UI redesigns | Avatar buttons got visible labels. Session revoke names now include the device. Trash `initialCursor` became a required prop. Theme moved to a submenu with `menuitemradio`. The real `FolderPicker` called unmocked server actions in jsdom. Drive card got a skeleton, empty state, `tab=integrations` callbacks and a stats grid. A persisted zustand store leaked grid view between tests | Switched to role/name queries. Passed `initialCursor`. Keyboard-driven submenu helper (Radix pointer-grace needs layout rects jsdom lacks). Mocked the `@/actions/folders` boundary. **Global zustand reset after each test** (zustand testing guide) plus `localStorage.clear()`. Added tests: palette apply/persist, trash paging (cursor fetch, end-of-list, error + retry), date-section merge toggle + persistence + rehydration, Drive loading skeleton/empty state, PDF Expand / Open-in-new-tab, too-large preview | It. 2 |
| D-05 | Environment | Medium | e2e: `browserType.launch: Executable doesn't exist … chromium_headless_shell-1255`. 1 failed, 87 not run | `@playwright/test` 1.65.2 pins browser rev 1255, which wasn't installed | Installed it. **The runner now runs `playwright install chromium` before e2e** (idempotent, a no-op when present) | It. 2 |
| D-06 | Test infrastructure | **High** | 13 integration tests failed in the next run: jobs vanished from `job:queue`, real thumbnails were generated | `tests/e2e/global-setup.ts` spawns the worker with `shell: true` on Windows. `worker.kill()` ended only `cmd.exe`, orphaning `bun run worker.ts` (PID 2484, alive after iteration 1), which kept consuming the test Redis | Killed the orphan. Teardown now ends the **whole process tree** (`taskkill /T /F` on Windows, `SIGTERM` elsewhere) plus an `exit`-hook safety net. **The runner refuses to start integration while any client is blocked on `BLMOVE`** against the test Redis, with an actionable message (guard verified: 0 consumers idle, 1 with a probe consumer) | It. 4–5 |
| D-07 | Test drift / weakened test | Medium | 9 e2e tests: 403 "Files can only be opened from inside Anticloud" | `ece01de` serves `/api/files/*` and `/api/jobs/*` only to `Sec-Fetch-Site: same-origin`, and Playwright's `page.request` sends no Fetch-Metadata. One password-lock assertion (`!= 200`) **passed only because of the gate** | New `appGet(page, url)` helper fetches from inside the page (a real same-origin browser request). Restored exact assertions (locked file → 404, foreign job ZIP → 404). **New e2e test for the gate itself:** non-browser client → 403 `no-store`; pasted URL → 303 to `/view/{id}`; in-app fetch → 200 with `Cross-Origin-Resource-Policy: same-origin` | It. 3 |
| D-08 | Test drift | Low | 13 e2e settings/2FA/sign-in/sign-up tests timed out | Settings split into `?tab=profile|appearance|security|integrations`, default Profile | Specs navigate to the right section. Role check uses the `dt "Role"` / `dd` pair. Added an e2e test for section navigation: default section, `aria-current`, heading focus, deep links, unknown tab fallback, Drive callback → Integrations | It. 3 |
| D-09 | Test drift | Low | 6 e2e tests: uploads, pagination, bulk download | Background upload queue (dialog closes, tray, "N files uploaded"). Destination is a combobox. Keyset infinite scroll replaced pagination. Checkbox renamed | Specs assert the new flow (tray region/heading, per-file "Uploaded to …", auto-refresh), the cursor request (`cursor=` + `sort`), end-of-list marker, renamed label. Trash search accepts either label (it depends on whether more pages exist) | It. 3 |
| **D-10** | **Product defect** | **High** | After a folder upload of more than 20 files, replacing any file failed for up to 60 s with 429 "Too many uploads" | `app/api/files/upload/route.ts` (300/60 s) and `app/api/files/[id]/replace/route.ts` (20/60 s) both counted into the same sliding-window key `upload:{userId}`. An e2e retry loop added earlier, on a mistaken "dropped click" diagnosis, hid the failure | Separate buckets, `upload:{id}` and `replace:{id}`, with shared constants `UPLOAD_RATE_LIMIT` / `REPLACE_RATE_LIMIT` in `lib/rate-limit.ts`. Documented limits unchanged. Regression test: 25 recent uploads don't block a replace, and a replace doesn't use upload budget. Retry loop removed; the e2e test now does one click with a plain assertion | It. 5 |
| D-11 | Test drift | Low | e2e expected the detail page after clicking a file name | `f7ca51b` opens the full-screen slide viewer from listings | The test goes through the viewer: locked-file notice, "1 of 2", "Next: …", then "Open details" | It. 4 |
| D-12 | Test defect (new test) | Low | The D-10 regression test expected 25 bucket entries, found 26 | The setup `uploadFile()` also counts as an upload | Compares against the count taken just before the replace; also asserts the replace bucket has exactly 1 entry | It. 5 |

---

## 7. Coverage changes

| Suite | Before (It. 1) | After (It. 5) | Δ | Added coverage |
|---|---:|---:|---:|---|
| Unit | 837 | 842 | +5 | Isolation gate SQL (anonymous + 4 roles) |
| Integration | 573 | 575 | +2 | Isolated folder subtree access matrix; upload/replace rate-limit independence |
| Components | 678 | 694 | +16 | Dedicated/isolated toolbar (+6), trash paging (+3), view preferences (+3), preview Expand/Open-in-tab and too-large (+2), color palette (+1), Drive loading skeleton (+1; the 2 "renders nothing" tests became empty-state tests) |
| E2E | 88 | 90 | +2 | App-only file gate; settings section navigation (and the slide viewer path inside an existing test) |
| **Total** | **2,176** | **2,201** | **+25** | |

### 7.1 Remaining gaps (not blocking; recommended next)

These modules from the new commits are covered only indirectly (through parents or e2e) and have no focused tests:

| Module | Indirect coverage today | Suggested test |
|---|---|---|
| `components/file-viewer.tsx` (slide viewer) | e2e locked-file path | Component: keyboard prev/next, download/open-in-tab links, per-kind rendering |
| `components/folder-picker.tsx` | mocked in `upload-dialog.test`, real render in `app-navigation.test` | Component: browse, create-new-folder validation, permission-check states (isolated/dedicated messages) |
| `components/folder-dedication-fields.tsx` | toolbar configure test | Component: user/group search, role select, isolate switch copy |
| `hooks/use-infinite-list.ts` / `components/load-more.tsx` | trash component tests, e2e | Unit/component: reset-token refetch, abort on unmount, overlap de-dup |
| `components/office-preview.tsx`, `markdown-preview.tsx` | none | Component with fixture DOCX/XLSX/PPTX/MD |
| `components/theme-palette-picker.tsx` | e2e appearance tests | Component: radiogroup keyboard nav, per-mode persistence |
| `lib/preview-kind.ts` | through `FilePreview` | Unit: MIME/extension matrix and `PREVIEW_MAX_BYTES` |

---

## 8. Change inventory

28 files changed, +673 / −159 lines (excluding this report).

**Product code (D-10):**
- `lib/rate-limit.ts` — `UPLOAD_RATE_LIMIT`, `REPLACE_RATE_LIMIT`, `uploadRateKey()`, `replaceRateKey()`
- `app/api/files/upload/route.ts` — uses the shared upload limit/key
- `app/api/files/[id]/replace/route.ts` — own `replace:{userId}` bucket

**Test infrastructure:**
- `scripts/test-runner.ts` — Playwright browser auto-install; stray job-consumer guard before integration
- `tests/e2e/global-setup.ts` — process-tree teardown + `exit` safety net
- `tests/e2e/support/e2e-helpers.ts` — `appGet()` same-origin in-page fetch helper
- `tests/helpers/components-render.tsx` — app-root `TooltipProvider` in `setup()`
- `tests/setup/components.ts` — global zustand store reset + `localStorage.clear()` after each test

**Test specs:**
- Unit: `tests/unit/lib/permissions.test.ts`
- Integration: `tests/integration/files/lib/folders-access.test.ts`, `tests/integration/files/api/replace-versions.test.ts`
- Components: `account-security`, `app-navigation`, `app/(app)/trash/trash-client`, `avatar-uploader`, `file-detail-client`, `file-list`, `folder-toolbar`, `google-drive-settings`
- E2E: `admin/admin`, `auth/sign-in`, `auth/sign-up`, `auth/two-factor`, `files/browse`, `files/detail`, `jobs/jobs`, `settings/account`, `sharing/sharing`

---

## 9. Risks & observations

1. **Shared e2e database state.** Specs share one database and one worker, and the rate limits are per account (the D-10 trigger). The trash search label depends on how many deleted rows exist, so the e2e selectors accept both states. Keep new specs to unique folders and names (`uid()`), as the existing helpers do.
2. **Windows process semantics.** Any new `spawn(..., { shell: true })` in the test harness must end its process tree. The runner guard catches stray queue consumers but not other orphans (for example a server holding port 3100).
3. **Browser revision drift.** Handled automatically now. The first run after a Playwright bump downloads about 250 MB.
4. **Radix + jsdom.** Submenus are driven by keyboard in component tests, because pointer-grace geometry doesn't exist in jsdom. Real pointer behaviour is still exercised in e2e.
5. **Not committed.** All changes are in the working tree on `main`; nothing has been committed or pushed.

---

## 10. Exit criteria

| Criterion | Status |
|---|---|
| All suites executed in one clean `bun run test` run | ✅ It. 5 |
| 0 failed, 0 skipped, no retries | ✅ |
| Every failure root-caused and classified | ✅ D-01 … D-12 |
| Product defects fixed with a regression test | ✅ D-10 |
| No assertion weakened; retry/force workarounds removed where a root cause was found | ✅ |
| Test-harness leaks that affect later runs eliminated | ✅ D-06 (teardown + guard) |

---

## 11. Reproduction

```powershell
# Full run (starts the disposable services, builds, runs all four suites)
bun run test

# Subsets used during the iterations
bun run test --only=unit,components
bun run test --only=e2e --no-build
bun run test --only=integration --filter=tests/integration/files/api/replace-versions.test.ts --no-services

# Stop the test containers afterwards
bun run test:services:down
```

Artifacts from the final run: `test-results/REPORT.md`, `test-results/report.json`, `test-results/vitest-{unit,integration,components}.json`, `test-results/playwright.json`, `playwright-report/index.html`.
