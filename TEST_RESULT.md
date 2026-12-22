# Test Result Report — anticloud

| Field | Value |
|---|---|
| Report ID | TR-2026-12-07-01, revision 5 (revision 5 adds the Rust backend run below; sections 1 to 12 describe the TypeScript backend of revision 4) |
| System under test | anticloud `0.1.0`, branch `main` at `bab2c65` (all changes committed and pushed, see §8) |
| Test campaign | Phase A: regression after 20 feature commits (`926a84c`…`59ca753`) landed since the last green run (2026-12-05). Phase B: closing the coverage gaps found in phase A (§7.1). Phase C: browser tests with real document fixtures (`.docx`, Markdown with embedded images). Phase D: an asserted Playwright snapshot of every page route, tab and dialog (§12) |
| Execution date | 2026-12-07, 09:43 – 14:56 UTC (16:43 – 21:56 WIB) |
| Entry point | `bun run test` → `scripts/test-runner.ts` (single command, all suites) |
| Execution host | Local workstation, disposable Docker services |
| **Final verdict** | **PASSED — 2,398 / 2,398 tests, 0 failed, 0 skipped, 0 flaky (iteration 18)** |

---

## Revision 5: Rust backend, 2026-12-22

System under test: the Rust API and worker behind the Caddy gateway, with Next.js for pages and Better-Auth (`RUST_MIGRATION.md`), on a local stack built from branch `claude/w7c-e2e-topology-71202f`. **Verdict: every suite passed. The load test (G6) and the production steps have not been run.**

| Suite | Tests | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|
| Rust workspace (`cargo test --workspace`) | 373 | 373 | 0 | 0 |
| Unit (Vitest, node) | 360 | 360 | 0 | 0 |
| Integration (Vitest) | 52 | 52 | 0 | 0 |
| Components (Vitest, jsdom) | 843 | 843 | 0 | 0 |
| End-to-end (Playwright, full topology, no retries) | 106 | 106 | 0 | 0 |
| **Total** | **1,734** | **1,734** | **0** | **0** |

The suites ran as separate commands on the same code, not as one `bun run test`. The unit and integration suites are smaller than in revision 4 because the tests of the deleted TypeScript backend went with it; the Rust tests, the parity replay and the e2e suite cover that behaviour now.

Also passed: `cargo fmt --check`, `cargo clippy -D warnings`, `tsc` for the app and the tests, and `scripts/cutover-smoke.ts` (12 of 12 steps). ESLint reports 5 errors, none in migration code: 2 in stock shadcn components (`calendar.tsx:90`, `carousel.tsx:98`) and 3 false positives on Playwright's `use` callback (`tests/e2e/support/fixtures.ts`).

### Gates (`RUST_MIGRATION.md` R13)

| Gate | Status | Evidence |
|---|---|---|
| G1 Rust tests | Pass | 373 of 373 |
| G2 Cross-stack contracts | Pass | Part of the Rust suite |
| G3 Resolver parity | Pass | Part of the Rust suite |
| G4 HTTP parity | Pass, on a local stack | 418 requests, 0 unexplained differences: [`backend/docs/g4-parity.md`](backend/docs/g4-parity.md) |
| G5 E2E | Pass, on a local stack | 106 of 106 |
| G6 Load | **Not run** | Needs the staging server |
| G7 Security review | Pass | No open high finding: [`backend/docs/g7-audit.md`](backend/docs/g7-audit.md) |

### Defects found in this run

| Defect | Severity | Fix |
|---|---|---|
| Scrolling search results past the first page failed (`/api/files?view=search` answered 400) | High | `routes/files.rs`; Rust test and new e2e test |
| Scan status answered 403 instead of 401 to signed-out callers | Low | `routes/scan.rs`; Rust test |
| Short database queries were slowed by Postgres JIT compilation | Medium | JIT is off on application connections (`3feb7ad`) |

### Still open

- G6 load test, rollback rehearsal (R13.4) and production cutover (R13.5).
- The target of 2 seconds for renaming a large folder is not confirmed. It has to be measured on the real server.
- Live checks against a Google Drive project and an SMTP server.

---

## 1. Executive summary

The full suite was re-run against the tip of `main`. The first iteration failed **67** tests and could not run the e2e suite at all (**87 skipped**). Over five iterations (phase A), every failure was traced to a root cause and fixed, ending in a clean run of 2,201 tests. Phase B (iterations 6–9) then added focused tests for every module listed as a gap in §7.1. Those tests exposed two more product defects (D-13, D-14), both fixed. Phase C (iterations 10–11) added a Playwright spec that previews a real Word document and a Markdown file with embedded images, built from reviewable fixtures. Phase D (iterations 12–18) added a Playwright walk-through that asserts and captures every page route, tab and dialog: 44 snapshots over all 23 routes, catalogued with their technical details in §12. It found one more product defect (D-18) and two e2e races (D-19, D-20), all fixed. The final run was a clean single execution of all four suites:

| Suite | Files | Tests | Passed | Failed | Skipped | Duration |
|---|---:|---:|---:|---:|---:|---:|
| Unit (Vitest, node) | 29 | 885 | 885 | 0 | 0 | 5.3 s |
| Integration (Vitest, real Postgres/Redis/MinIO) | 47 | 575 | 575 | 0 | 0 | 275.7 s |
| Components (Vitest, jsdom + Testing Library) | 67 | 833 | 833 | 0 | 0 | 96.6 s |
| End-to-end (Playwright, Chromium, production build) | 14 | 105 | 105 | 0 | 0 | 455.7 s |
| **Total** | **157** | **2,398** | **2,398** | **0** | **0** | **14 min 49 s** wall |

Key outcomes of phase A:

- **One product defect found and fixed (D-10, severity High).** Uploads and file replaces shared one rate-limit bucket with different ceilings (300/min and 20/min). After a folder upload of more than 20 files, the user couldn't replace any file for up to a minute ("Too many uploads"). An earlier e2e "dropped click" retry loop had hidden this bug; the loop has been removed.
- **Two test-infrastructure defects fixed that could corrupt other runs (D-05, D-06).** A Playwright browser-revision mismatch skipped the whole e2e suite. An e2e background worker left orphaned on Windows drained the test job queue and broke 13 integration tests in the next run.
- **One weakened assertion restored (D-07).** After the app-only file gate shipped, a password-lock e2e assertion (`status != 200`) passed only because of the gate's 403. It now asserts the real lock response (404).
- **The suite grew by 25 tests (2,176 → 2,201),** covering features that had no tests: isolated folders, dedicated-folder settings, view preferences, infinite scroll, the app-only file gate, settings sections, the slide viewer and the rate-limit separation.

Key outcomes of phase B:

- **Two more product defects found and fixed.** D-13: the "Dedicated to" person/group picker had no accessible name, so screen readers announced an unnamed combobox. D-14: Markdown previews never showed embedded `data:image/` images, because react-markdown's default URL transform blanked them before the component's own sanitize rules ran. D-14 is verified in a real browser under the production CSP.
- **Every §7.1 gap is closed, and the suite grew by 185 tests (2,201 → 2,386):** 43 unit, 139 component and 3 e2e, across 8 new component/unit files and 1 new e2e spec.

Key outcomes of phase C:

- **The Word preview is now tested with a real document in a real browser,** closing the main remaining gap from §7.2. Component tests had only exercised it through a stub. The real renderer showed the table, the embedded image (decoded at its true size) and the links, with the `javascript:` link defused.
- **Markdown embedded images are verified end to end:** inline and reference-style PNG/SVG `data:` images decode, while relative, `javascript:` and event-handler sources are refused. This re-confirms the D-14 fix with a committed fixture.
- **Fixtures are reproducible, not opaque.** `tests/e2e/fixtures/build-fixtures.ts` regenerates them byte for byte.
- **One repository-config slip was caught and fixed in the same phase (D-17).**

Key outcomes of phase D:

- **Every page route has an asserted snapshot.** `tests/e2e/snapshots/route-snapshots.spec.ts` (9 tests) visits all 23 `page.tsx` routes as a guest, a fresh member and the SUPERADMIN. It asserts each screen's landmarks, then captures it: 44 PNGs covering pages, tabs, sub-tabs, dialogs, menus and empty or error states. §12 maps routes to snapshots and gives each one its route, URL, account, scope, size and what was verified, with the image.
- **One product defect found and fixed (D-18).** List and grid thumbnails that loaded before React hydrated stayed invisible, because the missed `onLoad` left them at `opacity-0`. The snapshots showed blank thumbnails on `/starred` and `/files`.
- **Two e2e races found and fixed (D-19, D-20).** Label and text locators also matched the hidden copy React keeps in its Suspense container (`div#S:0`) until a streamed page is revealed. The window grew as the shared test database gained rows. Three locators were scoped to roles or landmarks; no app change was needed.
- **Every snapshot was reviewed by eye, and the captures were made trustworthy (D-21).** That review fixed blank strips under the sidebar, toasts covering dialogs, a loading skeleton captured as content, a dialog cut off by its own scroll area, and asserts that described things not on screen.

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
| 5 | 10:58:41 | `bun run test` | 2,201 | 2,201 | 0 | 0 | PASSED (end of phase A) |
| 6 | ≈11:15–11:35 | Targeted `bunx vitest run <new file>` per gap module (8 files) | 185 new | — | — | — | Iterated to green per file (see §5.6) |
| 7 | ≈11:36 | `bunx vitest run --project unit --project components` | 1,718 | 1,717 | 1 | 0 | FAILED |
| 8 | 11:39:45 | `bun run test --only=e2e --filter=viewer` (fresh build) | 4 | 4 | 0 | 0 | PASSED |
| 9 | 11:41:39 | `bun run test` | 2,386 | 2,386 | 0 | 0 | PASSED (end of phase B) |
| 10 | 12:01:15 | `bun run test --only=e2e --no-build --filter=document-previews` | 4 | 4 | 0 | 0 | PASSED |
| 11 | 12:31:58 | `bun run test` | 2,389 | 2,389 | 0 | 0 | PASSED (end of phase C) |
| 12 | — | `bun run test --only=e2e --no-build --filter=snapshots` | 10 | 10 | 0 | 0 | PASSED, but the screenshot review failed (D-21) |
| 13 | — | same, after the capture fixes (run twice) | 10 | 10 | 0 | 0 | PASSED |
| 14 | — | same, with the stricter image wait | 10 | 6 | 1 | 3 | FAILED (D-18 found) |
| 15 | — | `bun run test --only=e2e --filter=snapshots` (fresh build) | 10 | 10 | 0 | 0 | PASSED |
| 16 | 14:00:06 | `bun run test` | 2,398 | 2,397 | 1 | 0 | FAILED (D-19) |
| 17 | 14:25:05 | `bun run test` | 2,398 | 2,393 | 2 | 3 | FAILED (D-20) |
| **18** | **14:41:17** | **`bun run test`** | **2,398** | **2,398** | **0** | **0** | **PASSED** |

### Section matrix (status / duration)

| Section | It. 1 | It. 2 | It. 3 | It. 4 | It. 5 | It. 8 | It. 9 | It. 10 | It. 11 |
| **D-18** | **Product defect** | Medium | List and grid thumbnails sometimes stayed blank (seen on `/starred` and the admin's `/files`) | `components/file-thumbnail.tsx` shows the `<img>` only after React's `onLoad` sets `loaded`. A server-rendered image that finishes loading, or fails, before hydration never delivers `onLoad`/`onError` to React, so it stayed at `opacity-0`. Cached thumbnails hit this most | An `imgRef` callback reads `img.complete` on mount: `naturalWidth > 0` sets `loaded`, otherwise `errored` (type-icon fallback). Images still loading keep the event path. The snapshot helper now waits for on-screen images to be complete and visible, so a regression fails the spec instead of producing a blank capture (commit `f12a464`) | It. 15, 18 |
| D-19 | Test defect (race) | Medium | `admin.spec.ts` › disable/enable failed: `getByLabel('Search users')` resolved to 2 elements | Right after `page.goto()` resolves, a streamed page can still sit in React's hidden Suspense container (`div#S:0`, from `app/(app)/loading.tsx`) before it is revealed. `getByLabel` also matches `display:none` elements. The window grew as the persistent test database gained users, so `getUsers()` streamed later | `getByRole('textbox', { name: 'Search users' })`: role queries skip hidden elements and wait for the rendered one. No app change (commit `47245e9`) | It. 18 |
| D-20 | Test defect (race) | Medium | `organize.spec.ts` tags test and the snapshot spec's `/trash` check failed strict mode the same way | Same as D-19, with `getByText` | Scoped to `getByRole('main')` and `getByRole('table')`; the hidden container sits outside both (commit `b233471`) | It. 18 |
| D-21 | Test defect (new test) | Low | The first snapshot run passed, but its images didn't match their descriptions | Fixed-height sidebar in full-page captures; toasts over dialogs; a loading skeleton captured as content; a dialog cut off by its own scroll area; asserts written before the screens were seen | Viewport grown to the document height; toast, image and data waits; element capture at a taller viewport; asserts rewritten from the images. All fixed before the spec was committed (`9488636`) | It. 13 |
|---|---|---|---|---|---|---|---|---|---|
| preflight | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s |
| services | ✓ 5.2 s | ✓ 1.1 s | ✓ 0.9 s | ✓ 1.0 s | ✓ 1.1 s | ✓ 0.9 s | ✓ 1.0 s | ✓ 0.8 s | ✓ 0.9 s |
| schema | ✓ 8.8 s | ✓ 5.9 s | ✓ 3.8 s | ✓ 3.9 s | ✓ 4.8 s | ✓ 4.5 s | ✓ 5.1 s | ✓ 3.5 s | ✓ 3.3 s |
| unit | ✗ 7.3 s (836/837) | ✓ 6.2 s (842) | – | ✓ 4.3 s (842) | ✓ 6.3 s (842) | – | ✓ 6.0 s (885) | – | ✓ 4.2 s (885) |
| integration | ✗ 249.4 s (571/573) | ✗ 273.6 s (561/574) | – | ✗ 219.4 s (574/575) | ✓ 232.5 s (575) | – | ✓ 280.1 s (575) | – | ✓ 236.7 s (575) |
| components | ✗ 77.3 s (615/678) | ✓ 91.0 s (694) | – | ✓ 79.9 s (694) | ✓ 74.4 s (694) | – | ✓ 89.8 s (833) | – | ✓ 69.6 s (833) |
| build | ✓ 56.8 s | ✓ 55.4 s | skipped (`--no-build`) | ✓ 50.3 s | ✓ 47.9 s | ✓ 45.1 s | ✓ 51.7 s | skipped (`--no-build`) | ✓ 41.9 s |
| e2e | ✗ 27.5 s (0/88, 87 not run) | ✗ 1,493.2 s (60/88) | ✗ 293.7 s (88/90) | ✓ 295.7 s (90) | ✓ 326.0 s (90) | ✓ 35.4 s (4, viewer only) | ✓ 395.5 s (93) | ✓ 20.8 s (4, document previews only) | ✓ 340.6 s (96) |

> Iteration 7 ran outside the runner (two Vitest projects directly), so it has no section row. Iteration 10 reused the iteration-9 build. No product code changed between them, so the build already contained the D-14 fix.

Phase D full runs:

| Section | It. 16 | It. 17 | It. 18 |
|---|---|---|---|
| preflight | ✓ 0.0 s | ✓ 0.0 s | ✓ 0.0 s |
| services | ✓ 1.2 s | ✓ 1.0 s | ✓ 0.9 s |
| schema | ✓ 6.5 s | ✓ 6.4 s | ✓ 4.8 s |
| unit | ✓ 6.4 s (885) | ✓ 4.6 s (885) | ✓ 5.3 s (885) |
| integration | ✓ 308.4 s (575) | ✓ 300.9 s (575) | ✓ 275.7 s (575) |
| components | ✓ 72.0 s (833) | ✓ 69.7 s (833) | ✓ 96.6 s (833) |
| build | ✓ 46.2 s | ✓ 46.9 s | ✓ 50.0 s |
| e2e | ✗ 398.1 s (104/105) | ✗ 362.9 s (100/105, 3 not run) | ✓ 455.7 s (105) |

> Iterations 12–15 ran only the snapshot spec, so they have no section rows. Their start times weren't recorded (—); they ran in that order between 12:43 and 14:00 UTC. Between iterations, targeted re-runs (`--filter=tests/e2e/admin/admin.spec.ts`, `--filter=organize`, `--filter=snapshots`) reproduced and verified each fix. A throwaway probe spec, deleted afterwards and never committed, recorded the DOM after `goto` for D-19.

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

### 5.6 Iteration 6 — phase B, focused tests per gap module

Each §7.1 module got a new test file, run on its own with `bunx vitest run --project <unit|components> <file>` until green, then committed separately. Results of the first run of each file:

| File | Tests | First run | Outcome |
|---|---:|---|---|
| `tests/unit/lib/preview-kind.test.ts` | 43 | 43/43 | — |
| `tests/components/infinite-list.test.tsx` | 26 | 26/26 | — |
| `tests/components/theme-palette-picker.test.tsx` | 10 | 10/10 | — |
| `tests/components/folder-dedication-fields.test.tsx` | 14 | 4/13 | **D-13** (product, 9 failures); then 1 expectation fixed → D-16 |
| `tests/components/folder-picker.test.tsx` | 25 | 23/25 | D-16 (2 expectations) |
| `tests/components/file-viewer.test.tsx` | 28 | 28/28 | — |
| `tests/components/office-preview.test.tsx` | 19 | 18/19 | D-16 (ESM namespace spy) |
| `tests/components/markdown-preview.test.tsx` | 17 | 16/17 | **D-14** (product) |

### 5.7 Iteration 7 — unit + components together

1,717/1,718. The one failure was the new 1,000-row spreadsheet test, which took 5.8 s against Vitest's 5 s default while both projects ran in parallel (it passes when run on its own) → **D-15**.

### 5.8 Iteration 8 — new viewer e2e spec on a fresh build

4/4 (setup + 3 viewer tests). The build included the D-14 fix; the spec checks that the embedded PNG actually decodes (`naturalWidth === 1`) under the production CSP (`img-src 'self' blob: data:`).

> An earlier attempt at 11:38 used `--only=build,e2e` and was rejected by the runner's argument parser ("Unknown suite(s) in --only: build"): `build` isn't a selectable suite because `e2e` always builds unless `--no-build` is given. No tests ran; this is an operator error, not an iteration.

### 5.9 Iteration 9 — final acceptance run

**2,386/2,386 passed, 0 skipped, no retries** (`playwright.json` shows no result with `retry > 0`). The five slowest e2e tests: 2FA enable + TOTP sign-in 32.7 s · folder create/rename/delete 10.9 s · admin disable/enable 9.7 s · tags 9.6 s · share as viewer 9.0 s.

The 2FA test takes 15–33 s depending on where the run falls in the 30-second TOTP window: `stableTotp()` waits for a fresh window so the code can't expire mid-submit. This is expected, not a slowdown.

### 5.10 Iteration 10 — phase C, document previews with real fixtures

4/4 (setup + 3 tests), passing on the first run. Fixtures, all in `tests/e2e/fixtures/`, generated by `build-fixtures.ts`:

| Fixture | Bytes | Content |
|---|---:|---|
| `report.docx` | 3,492 | Real OOXML package (7 parts, DEFLATE): `[Content_Types].xml`, package/document relationships, core properties, styles, `word/document.xml` with a Heading1, a paragraph, a 3×2 table, an inline DrawingML picture (`word/media/chart.png`, 48×24), an external `https` hyperlink and a `javascript:` hyperlink |
| `embedded-images.md` | 847 | Inline `data:image/png` (20×10), reference-style `data:image/svg+xml` (30×15), a GFM table, and sources that must be refused: relative path, `javascript:` image, raw HTML `<img onerror=…>` |

Determinism check: two consecutive generator runs produced identical SHA-1s (`fa577fab…` for the docx, `1a3df45e…` for the Markdown), and the committed blobs match them. The first draft wasn't deterministic, because JSZip auto-creates folder entries stamped with the current time; `createFolders: false` fixed it, matching how Word writes packages.

| Test | Asserts |
|---|---|
| Word document on `/files/<id>` | One same-origin `GET /api/files/<id>` → 200. `section.docx` shows the heading, paragraph and 3 table rows. The picture is inlined as `data:image/png` and decodes to 48×24. "Full results" keeps its `https` URL with `target=_blank` and `rel="noopener noreferrer nofollow"`. The `javascript:` link has no `href`, and clicking it opens no dialog and doesn't navigate |
| Word document in the slide viewer | The listing click opens the viewer with `?preview=<id>` and "1 of 1". The document and its image render and decode. "Open in new tab" points to `/view/<id>` |
| Markdown on `/files/<id>` | Inline PNG decodes to 20×10 and reference-style SVG to 30×15. The raw HTML `<img>` keeps its `data:` source but loses `onerror`. Relative and `javascript:` images show only their alt text (exactly 3 `<img>`). The Source view equals the fixture file |

Each test has a `page.on("dialog")` guard that fails it if any alert or confirm opens, which would mean a `javascript:` URL or event handler ran.

### 5.11 Iteration 11 — final acceptance run

**2,389/2,389 passed, 0 skipped, no retries.** The new specs took 2.1 s (Word, detail page), 1.4 s (Word, viewer) and 1.5 s (Markdown).

---

### 5.12 Iteration 12 — phase D, first snapshot run

10/10 (setup + 9 tests), 44 PNGs and a manifest written to `test-results/route-snapshots/`. The suite passed, but every image was then opened and compared with its manifest entry, and that review didn't pass (D-21). Problems found:

- Full-page captures had a blank strip under the sidebar, which is sized to the viewport.
- The "2 files uploaded" toast covered the new-folder dialog, the row menu and the viewer.
- The upload dialog's file list was cut off by the dialog's own scroll area.
- `/notifications` was captured while its loading skeleton was still showing.
- Two thumbnails were blank (`/starred`, the admin's `/files`).
- Several `asserts` strings described things that weren't on screen, such as a password-policy hint on sign-up, a "New version" action and Requests sub-tabs.

### 5.13 Iteration 13 — capture fixes

10/10, run twice (the second time for the taller upload-dialog capture). Changes:

- `snap()` grows the viewport to the document height for full-page captures, waits for fonts and on-screen images, and records the captured size.
- The spec waits for toasts to clear, waits for the share notification, and captures the upload dialog as an element at a 1280×1400 viewport so it fits without scrolling.
- It now also asserts that the listing refreshes with the two uploaded files.
- Every `asserts` entry was rewritten from what the image shows.

### 5.14 Iteration 14 — stricter image wait, D-18 found

6 passed, 1 failed, 3 not run (serial mode). The image wait now also required thumbnails to drop `opacity-0`. `/recent` never did, which surfaced D-18. The blank thumbnails from iteration 12 had the same cause.

### 5.15 Iteration 15 — fresh build with the D-18 fix

10/10. The `/starred`, `/files` (admin) and `/files?folderPath=/Photos` (grid) thumbnails all render.

### 5.16 Iteration 16 — full run, D-19

2,397/2,398. `admin.spec.ts` › "disables an account…" failed strict mode: `getByLabel('Search users')` resolved to 2 elements. The failure reproduced 3/3 alone, and also with the pre-D-18 thumbnail component rebuilt, so D-18 was ruled out. A probe showed the streamed page in a hidden `div#S:0` right after `goto` resolves (D-19).

### 5.17 Iteration 17 — full run, D-20

2,393 passed, 2 failed, 3 not run. Two more locators hit the same race: `organize.spec.ts` (`getByText('No tags added yet')`) and the snapshot spec's `/trash` check (`getByText('Old draft.txt')`). The 3 not run are the snapshot spec's serial tests after its failure.

### 5.18 Iteration 18 — final acceptance run

**2,398/2,398 passed, 0 skipped, no retries** (`playwright.json`: no result with `retry > 0`; 14 spec files). The snapshot spec's 9 tests took 2.7 s, 4.0 s, 4.7 s, 10.1 s, 5.8 s, 11.2 s, 1.0 s, 2.4 s and 5.2 s. The 44 snapshots in `docs/test-snapshots/` and §12 come from this run.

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
| **D-13** | **Product defect (a11y)** | Medium | The "Dedicated to" person/group picker had no accessible name; 9 new tests couldn't find it by role and name | `components/folder-dedication-fields.tsx`: a `role="combobox"` button doesn't take its name from its content, and the visible `<Label>` wasn't associated with it. Affects the New folder and Dedicated folder settings dialogs | `TargetPicker` takes an `id` for its trigger; the label uses `htmlFor="dedication-target"`. Tests query the picker as `combobox "Dedicated to"` (commit `dfda57d`) | It. 6, 9 |
| **D-14** | **Product defect** | Medium | Embedded `data:image/` images in Markdown previews always showed the "Image unavailable" placeholder | `components/markdown-preview.tsx` deliberately allows them (the sanitize schema adds `data` to `src` protocols; `MarkdownImage` accepts `data:image/`), but react-markdown's `defaultUrlTransform` allows only http(s)/irc(s)/mailto/xmpp and blanked them first | A `urlTransform` keeps `data:image/` on `src` only and passes everything else to `defaultUrlTransform`, so `data:` links are still removed. Images inside `<img>` can't run script, and the CSP already allows `img-src data:` (commit `21b3314`). Covered by a component test and the viewer e2e spec | It. 6, 8, 9 |
| D-15 | Test defect (new test) | Low | The 1,000-row sheet cap test timed out at 5.8 s in a parallel run | Rendering 1,000 jsdom rows × 51 cells is CPU-bound; it passed alone | Explicit 20 s timeout on that one test; assertions unchanged (commit `fe58a2d`) | It. 9 |
| D-16 | Test defect (new tests) | Low | 4 wrong expectations in new tests, caught on their first targeted run | cmdk shows `CommandEmpty` (the 2-character hint) only when no group matches; the folder picker shows a parent-path hint from depth 1, not 2; shadcn `CommandItem` renders its own hidden check icon; ESM module namespaces (`xlsx`) can't be spied on | Hint covered by its own case with no groups; expectations match the component; the picker's check is counted (2 on the current folder); the unreadable-workbook case uses real corrupt bytes (ZIP signature + garbage) | It. 6 |
| D-17 | Repository config (introduced in phase C) | Low | `git` warned "binary*.docx is not a valid attribute name" while the fixtures were committed | `.gitattributes` had no trailing newline, so the appended rules joined its last line into `*.pdf  binary*.docx binary`. That dropped the `binary` attribute from PDFs and never applied it to `.docx` | Rules split onto separate lines (commit `17bd3f9`). `git check-attr` confirms `*.pdf`/`*.docx` are binary and the Markdown fixture is text with `eol=lf`. The committed fixture blobs were byte-identical to the generator output, because git had auto-detected the docx as binary from its NUL bytes | It. 11 |

---

## 7. Coverage changes

Phase A:

| Suite | Before (It. 1) | After (It. 5) | Δ | Added coverage |
|---|---:|---:|---:|---|
| Unit | 837 | 842 | +5 | Isolation gate SQL (anonymous + 4 roles) |
| Integration | 573 | 575 | +2 | Isolated folder subtree access matrix; upload/replace rate-limit independence |
| Components | 678 | 694 | +16 | Dedicated/isolated toolbar (+6), trash paging (+3), view preferences (+3), preview Expand/Open-in-tab and too-large (+2), color palette (+1), Drive loading skeleton (+1; the 2 "renders nothing" tests became empty-state tests) |
| E2E | 88 | 90 | +2 | App-only file gate; settings section navigation (and the slide viewer path inside an existing test) |
| **Total** | **2,176** | **2,201** | **+25** | |

Phase B:

| Suite | Before (It. 5) | After (It. 9) | Δ | Added coverage |
|---|---:|---:|---:|---|
| Unit | 842 | 885 | +43 | `lib/preview-kind.ts`: `fileExtension`, the MIME × extension matrix of `previewKindFor`, `PREVIEW_MAX_BYTES` |
| Integration | 575 | 575 | 0 | — |
| Components | 694 | 833 | +139 | Infinite list + `LoadMore` (+26), theme palette picker (+10), dedication fields (+14), folder picker (+25), file viewer + `usePreviewParam` + `viewerLinkClick` (+28), office previews (+19), Markdown preview (+17) |
| E2E | 90 | 93 | +3 | `files/viewer.spec.ts`: arrow-key paging across Markdown/CSV/binary, `?preview=` URL state (Back, shared link, Close), modified clicks and detail links |
| **Total** | **2,201** | **2,386** | **+185** | |

Phase C:

| Suite | Before (It. 9) | After (It. 11) | Δ | Added coverage |
|---|---:|---:|---:|---|
| E2E | 93 | 96 | +3 | `files/document-previews.spec.ts`: real `.docx` through docx-preview (detail page and viewer), Markdown `data:` image embeds and refused sources |
| **Total** | **2,386** | **2,389** | **+3** | |

Phase D:

| Suite | Before (It. 11) | After (It. 18) | Δ | Added coverage |
|---|---:|---:|---:|---|
| E2E | 96 | 105 | +9 | `snapshots/route-snapshots.spec.ts`: all 23 page routes, as guest, member and admin, with their tabs, dialogs, menus and empty/error states (44 asserted snapshots, §12) |
| **Total** | **2,389** | **2,398** | **+9** | |

### 7.1 Gaps found in phase A — status

All closed in phase B:

| Module | Gap (phase A) | Closed by | Commit |
|---|---|---|---|
| `components/file-viewer.tsx` (slide viewer) | e2e locked-file path only | `tests/components/file-viewer.test.tsx` (28) + `tests/e2e/files/viewer.spec.ts` (3) | `57caf4c`, `75956ff` |
| `components/folder-picker.tsx` | mocked or indirect | `tests/components/folder-picker.test.tsx` (25) | `1de2ce1` |
| `components/folder-dedication-fields.tsx` | toolbar configure test only | `tests/components/folder-dedication-fields.test.tsx` (14), found D-13 | `dfda57d`, `1a44f02` |
| `hooks/use-infinite-list.ts` / `components/load-more.tsx` | trash tests, e2e | `tests/components/infinite-list.test.tsx` (26) | `07595d0` |
| `components/office-preview.tsx` | none | `tests/components/office-preview.test.tsx` (19) | `833b001`, `fe58a2d` |
| `components/markdown-preview.tsx` | none | `tests/components/markdown-preview.test.tsx` (17), found D-14 | `21b3314`, `4fa8025` |
| `components/theme-palette-picker.tsx` | e2e appearance tests | `tests/components/theme-palette-picker.test.tsx` (10) | `fd2e26a` |
| `lib/preview-kind.ts` | through `FilePreview` | `tests/unit/lib/preview-kind.test.ts` (43) | `c023078` |

Test doubles used, and why:
- `docx-preview` and `pptx-preview` are stubbed: they need canvas and font layout, which jsdom lacks. The stubs inject representative markup, so link scrubbing, renderer options, failure and teardown paths still run.
- SheetJS, the remark/rehype pipeline, KaTeX, highlight.js, next-themes and cmdk run for real.

### 7.2 Remaining gaps (not blocking)

- ~~DOCX rendering fidelity~~ — **closed in phase C** by `files/document-previews.spec.ts` with a real `.docx` fixture.
- **PPTX rendering fidelity.** Still only covered through the component-test stub. A real `.pptx` fixture can be added to `build-fixtures.ts` the same way.
- **XLSX in the browser.** SheetJS parsing runs for real in component tests; only the CSV path is checked in e2e (`files/viewer.spec.ts`).
- **`usePreviewParam` popstate sync.** Covered in e2e (Back closes the viewer), but the component tests use a static `useSearchParams` shim.

---

## 8. Change inventory

All changes are committed and pushed to `origin/main`, one contextual commit per step:

| Commit | Type | Summary |
|---|---|---|
| `7f3888f` | fix(uploads) | D-10: replaces counted in their own rate-limit bucket + regression test |
| `7064936` | test(runner) | D-05/D-06: process-tree teardown, stray-consumer guard, browser auto-install |
| `2630ab0` | test(folders) | D-01: isolation gate SQL and isolated subtree access |
| `f3fc590` | test(components) | D-02/D-04: app-root providers, zustand reset |
| `ef5838c` | test(components) | D-03/D-04: specs aligned with the redesigned UI |
| `c99935a` | test(e2e) | D-07/D-08/D-09/D-11: `appGet`, settings tabs, upload queue, viewer |
| `4cc02ef` | docs(tests) | This report (revision 1) |
| `c023078` | test(preview) | `lib/preview-kind.ts` unit tests |
| `07595d0` | test(paging) | Infinite list + `LoadMore` |
| `fd2e26a` | test(theme) | Theme palette picker |
| `dfda57d` | fix(folders) | D-13: accessible name for the dedication picker |
| `1a44f02` | test(folders) | Dedication fields + payload helpers |
| `1de2ce1` | test(uploads) | Destination folder picker |
| `57caf4c` | test(viewer) | Slide viewer, `usePreviewParam`, `viewerLinkClick`, `AppFileViewer` |
| `833b001` | test(preview) | Office previews |
| `21b3314` | fix(preview) | D-14: embedded `data:` images in Markdown previews |
| `4fa8025` | test(preview) | Markdown preview |
| `fe58a2d` | test(preview) | D-15: timeout for the 1,000-row sheet test |
| `75956ff` | test(e2e) | Viewer e2e spec |
| `9089175` | docs(tests) | This report (revision 2) |
| `b26613c` | test(e2e) | Reproducible `.docx` and Markdown fixtures + generator; `.gitattributes` entries |
| `ea145c1` | test(e2e) | Document previews spec |
| `17bd3f9` | fix(repo) | D-17: `.gitattributes` rule split |
| `7f95d75` | docs(tests) | This report (revision 3) |
| `65f461e` | refactor(e2e) | PNG encoder extracted to `tests/e2e/fixtures/png.ts` |
| `f12a464` | fix(files) | D-18: thumbnails that load before hydration |
| `9488636` | test(e2e) | Snapshot helper + route snapshot spec |
| `47245e9` | test(e2e) | D-19: admin user search by role |
| `b233471` | test(e2e) | D-20: text assertions scoped to rendered landmarks |
| `bab2c65` | docs(tests) | The 44 snapshots + manifest in `docs/test-snapshots/` |

Phase A detail (28 files changed, +673 / −159 lines):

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

**Test specs (phase A):**
- Unit: `tests/unit/lib/permissions.test.ts`
- Integration: `tests/integration/files/lib/folders-access.test.ts`, `tests/integration/files/api/replace-versions.test.ts`
- Components: `account-security`, `app-navigation`, `app/(app)/trash/trash-client`, `avatar-uploader`, `file-detail-client`, `file-list`, `folder-toolbar`, `google-drive-settings`
- E2E: `admin/admin`, `auth/sign-in`, `auth/sign-up`, `auth/two-factor`, `files/browse`, `files/detail`, `jobs/jobs`, `settings/account`, `sharing/sharing`

**Phase B:**
- Product code: `components/folder-dedication-fields.tsx` (D-13), `components/markdown-preview.tsx` (D-14)
- New unit test: `tests/unit/lib/preview-kind.test.ts`
- New component tests: `tests/components/{infinite-list,theme-palette-picker,folder-dedication-fields,folder-picker,file-viewer,office-preview,markdown-preview}.test.tsx`
- New e2e spec: `tests/e2e/files/viewer.spec.ts`

**Phase C:**
- New fixtures: `tests/e2e/fixtures/build-fixtures.ts`, `report.docx`, `embedded-images.md`
- New e2e spec: `tests/e2e/files/document-previews.spec.ts`
- Repository config: `.gitattributes` (`*.docx`/`*.xlsx`/`*.pptx` binary, fixture Markdown pinned to LF; D-17)

**Phase D:**
- Product code: `components/file-thumbnail.tsx` (D-18)
- New fixture helper: `tests/e2e/fixtures/png.ts` (`solidPng`), now shared by `build-fixtures.ts` (fixtures unchanged, byte-identical)
- New support module: `tests/e2e/support/snapshots.ts` (`snap`, `waitForToastsToClear`, `SNAPSHOT_DIR`)
- New e2e spec: `tests/e2e/snapshots/route-snapshots.spec.ts`
- Spec fixes: `tests/e2e/admin/admin.spec.ts` (D-19), `tests/e2e/organize/organize.spec.ts` (D-20)
- Report assets: `docs/test-snapshots/*.png` (44) + `manifest.jsonl`

---

## 9. Risks & observations

1. **Shared e2e database state.** Specs share one database and one worker, and the rate limits are per account (the D-10 trigger). The trash search label depends on how many deleted rows exist, so the e2e selectors accept both states. Keep new specs to unique folders and names (`uid()`), as the existing helpers do.
2. **Windows process semantics.** Any new `spawn(..., { shell: true })` in the test harness must end its process tree. The runner guard catches stray queue consumers but not other orphans (for example a server holding port 3100).
3. **Browser revision drift.** Handled automatically now. The first run after a Playwright bump downloads about 250 MB.
4. **Radix + jsdom.** Submenus are driven by keyboard in component tests, because pointer-grace geometry doesn't exist in jsdom. Real pointer behaviour is still exercised in e2e.
5. **Parallel CPU load in component tests.** Heavy jsdom renders can exceed the 5 s default when unit and components run together (D-15). Give large-DOM tests an explicit timeout rather than shrinking what they check.
6. **Stubbed renderers.** `docx-preview`/`pptx-preview` output is stubbed in component tests. A `docx-preview` upgrade is now caught by the phase C e2e spec (it selects `section.docx`), but a `pptx-preview` upgrade still isn't (§7.2).
7. **Fixture drift.** The fixture sizes in `document-previews.spec.ts` must match `DOCX_IMAGE`/`MD_IMAGES` in `build-fixtures.ts`. After changing the generator, rebuild the fixtures and update both.
8. **Streamed pages in e2e.** Pages under `app/(app)` stream behind `loading.tsx`, and for a moment after `goto` a hidden copy sits in `div#S:0` (D-19, D-20). Prefer role queries, or scope text queries to `main` or a table. Bare `getByLabel`/`getByText` may pass on an empty database and fail once it has grown.
9. **Shared database growth.** The test containers keep their data between runs until `bun run test:services:down`, so later runs are slower and race windows wider. That is what exposed D-19/D-20. A fresh database would hide them, which is why the fixes are in the locators.
10. **Snapshots are evidence, not baselines.** The route snapshots are reviewed images, not `toHaveScreenshot` comparisons, so a visual change fails a run only if it breaks an assertion. Times, ids and user names change on every run.
11. **PDF frames in headless Chromium.** Playwright's `chromium-headless-shell` has no built-in PDF viewer, so PDF iframes (`07-public-file`, `09-share-link-open`) capture as blank frames. The specs assert the frame and its title, not the rendered pages; PDF content is covered by the integration download tests.
12. **SUPERADMIN listing scope.** `44-admin-navigation` shows other users' files and folders in the admin's root listing. This is by design (`lib/file-list.ts`: "SUPERADMIN → all non-deleted files"), not a leak, but worth knowing when reading admin screenshots.

---

## 10. Exit criteria

| Criterion | Status |
|---|---|
| All suites executed in one clean `bun run test` run | ✅ It. 5 (phase A), It. 9 (phase B), It. 11 (phase C), It. 18 (phase D) |
| 0 failed, 0 skipped, no retries | ✅ |
| Every failure root-caused and classified | ✅ D-01 … D-21 |
| Product defects fixed with a regression test | ✅ D-10, D-13, D-14, D-18 |
| Every §7.1 coverage gap has focused tests | ✅ 8/8 modules |
| Office/Markdown previews verified with real files in a browser | ✅ `.docx` + Markdown (PPTX/XLSX: see §7.2) |
| No assertion weakened; retry/force workarounds removed where a root cause was found | ✅ |
| Test-harness leaks that affect later runs eliminated | ✅ D-06 (teardown + guard) |
| Every page route has an asserted, reviewed snapshot | ✅ 23/23 routes, 44 snapshots (§12) |
| Final clean run on the tip of `main` | ✅ It. 18 (phase D): 2,398/2,398 |

---

## 11. Reproduction

```powershell
# Full run (starts the disposable services, builds, runs all four suites)
bun run test

# Subsets used during the iterations
bun run test --only=unit,components
bun run test --only=e2e --no-build
bun run test --only=e2e --filter=viewer          # builds first (no --no-build)
bun run test --only=e2e --no-build --filter=document-previews

# Rebuild the e2e document fixtures (deterministic output)
bun tests/e2e/fixtures/build-fixtures.ts
bunx vitest run --project components tests/components/markdown-preview.test.tsx
bun run test --only=integration --filter=tests/integration/files/api/replace-versions.test.ts --no-services

# Stop the test containers afterwards
bun run test:services:down

# Route snapshots only (writes test-results/route-snapshots/*.png + manifest.jsonl)
bun run test --only=e2e --filter=snapshots
```

Artifacts from the final run: `test-results/route-snapshots/` (copied to `docs/test-snapshots/`), `test-results/REPORT.md`, `test-results/report.json`, `test-results/vitest-{unit,integration,components}.json`, `test-results/playwright.json`, `playwright-report/index.html`.

---

## 12. Route snapshot catalog

Produced by `tests/e2e/snapshots/route-snapshots.spec.ts` in iteration 18 (`bun run test`, production build, Chromium headless shell rev 1255). The images are committed in `docs/test-snapshots/`, and the manifest each entry below is generated from is `docs/test-snapshots/manifest.jsonl`. Every snapshot is also attached to that test in the Playwright HTML report.

### 12.1 How the snapshots are taken

| Aspect | Detail |
|---|---|
| Spec | 9 tests in `test.describe.configure({ mode: "serial" })`, grouped as anonymous, member and admin routes |
| Viewport | 1280×800 (`test.use`); the upload dialog is captured at 1280×1400 so it fits without its own scrolling |
| Accounts | **anonymous**: a fresh context with no cookies. **member**: a brand-new VIEWER account per run (`freshAccount("snapshot")`), plus a second one (`snap2fa`) for 2FA. **admin**: the seeded SUPERADMIN (`storageStateFor("admin")`). Alice, a seeded VIEWER, shares a file with the member through the UI for `/shared` and `/notifications` |
| Seed data | Uploaded through the real `/api/files/upload` API before the first test. `/Projects`: `Q3 report.docx` (fixture), `Field notes.md` (fixture), `Budget 2026.csv`. `/Photos`: `Team photo.png`, `Sunset.png` (640×360 PNGs from `solidPng`). `/`: `Handbook.pdf`, `Meeting notes.txt`, `Old draft.txt`. `/Public`: `Press kit <uid>.pdf` (PUBLIC). Created through the UI during the run: the "Vendor review" password link (`vendorpass1`), uploads `Kickoff agenda.txt` and `Logo.png`, a star, a share, and a delete |
| Order of work | Each step first asserts the screen's landmarks (headings, roles, URL, `aria-current`, `aria-selected`, `aria-pressed`, row content, toasts), and only then captures |
| Capture (`support/snapshots.ts`) | Waits for `document.fonts.ready` and for every on-screen `<img>` to be complete and visible (D-18). Full-page captures grow the viewport to `scrollHeight` (max 4000 px), then restore it. `animations: "disabled"`, `caret: "hide"` |
| Scopes | **full page**: the whole document. **viewport**: what a user sees, used for dialogs, menus and overlays. **element**: just the dialog |
| Values that vary per run | File ids, user names (`Fresh snapshot_<uid>`), relative times, audit timestamps, share-link tokens |

### 12.2 Route coverage

All 23 `page.tsx` routes in `app/`:

| # | Route | Page file | Viewed as | Snapshots |
|---|---|---|---|---|
| 1 | `/` | `app/page.tsx` | anonymous | 01 (redirect to `/sign-in` asserted) |
| 2 | `/sign-in` | `app/(auth)/sign-in/page.tsx` | anonymous | 01, 02 |
| 3 | `/sign-up` | `app/(auth)/sign-up/page.tsx` | anonymous | 03 |
| 4 | `/two-factor` | `app/(auth)/two-factor/page.tsx` | anonymous (password accepted, 2FA pending) | 05 |
| 5 | `/public` | `app/public/page.tsx` | anonymous | 06 |
| 6 | `/public/[id]` | `app/public/[id]/page.tsx` | anonymous | 07 |
| 7 | `/s/[token]` | `app/s/[token]/page.tsx` | anonymous | 08, 09 |
| 8 | `/files` | `app/(app)/files/page.tsx` | member, admin | 10–17, 44 |
| 9 | `/files/[id]` | `app/(app)/files/[id]/page.tsx` | member | 18–24, 26 |
| 10 | `/view/[id]` | `app/view/[id]/page.tsx` | member | 25 |
| 11 | `/recent` | `app/(app)/recent/page.tsx` | member | 27 |
| 12 | `/starred` | `app/(app)/starred/page.tsx` | member | 28 |
| 13 | `/shared` | `app/(app)/shared/page.tsx` | member | 29 |
| 14 | `/search` | `app/(app)/search/page.tsx` | member | 30 |
| 15 | `/trash` | `app/(app)/trash/page.tsx` | member | 31 |
| 16 | `/storage` | `app/(app)/storage/page.tsx` | member | 32 |
| 17 | `/notifications` | `app/(app)/notifications/page.tsx` | member | 33 |
| 18 | `/groups` | `app/(app)/groups/page.tsx` | member | 34 |
| 19 | `/settings` | `app/(app)/settings/page.tsx` | member | 04, 35–38 |
| 20 | `/admin/users` | `app/(app)/admin/users/page.tsx` | admin | 39, 40 |
| 21 | `/admin/jobs` | `app/(app)/admin/jobs/page.tsx` | admin | 41 |
| 22 | `/admin/audit` | `app/(app)/admin/audit/page.tsx` | admin | 42 |
| 23 | `/admin/recycle-bin` | `app/(app)/admin/recycle-bin/page.tsx` | admin | 43 |

Sub-sections captured within routes: 2FA setup dialog (04); grid view (12); upload dialog, upload tray, new-folder dialog, row menu and slide viewer (13–17); Overview, Versions, Sharing (People), Notes and Sharing › Links tabs (18–22); Markdown preview (23); Replace File Binary dialog (24); not-found state (26); four settings sections (35–38); Add user dialog (40); admin sidebar (44).

### 12.3 Snapshots

#### auth pages: /, /sign-in, /sign-up

##### `01-sign-in` — Sign-in form (reached from / and every protected route)

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/sign-in` | `/sign-in` | anonymous | full page | 1280x800 |

Verified on screen: / redirects an anonymous visitor to /sign-in; heading Sign in; Email or Username and Password fields.

<img src="docs/test-snapshots/01-sign-in.png" alt="01-sign-in: Sign-in form (reached from / and every protected route)" width="640">

##### `02-sign-in-validation` — Client-side validation

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/sign-in` | `/sign-in` | anonymous | full page | 1280x800 viewport, captured at 1280x861 |

Verified on screen: submitting the empty form shows Email or username is required; and Password is required, both labels turn red; Continue as guest and Sign up remain available.

<img src="docs/test-snapshots/02-sign-in-validation.png" alt="02-sign-in-validation: Client-side validation" width="640">

##### `03-sign-up` — Registration form

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/sign-up` | `/sign-up` | anonymous | full page | 1280x800 viewport, captured at 1280x809 |

Verified on screen: heading Create account; Full Name, Username, Email, Password and Confirm Password fields; link back to Sign in.

<img src="docs/test-snapshots/03-sign-up.png" alt="03-sign-up: Registration form" width="640">

#### two-factor check: /two-factor

##### `04-settings-2fa-setup-dialog` — Dialog: Set up two-factor authentication (QR step)

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/settings?tab=security` | `/settings?tab=security` | member | viewport | 1280x800 |

Verified on screen: password confirmed; QR code image Two-factor QR code; manual key shown under Can't scan?.

<img src="docs/test-snapshots/04-settings-2fa-setup-dialog.png" alt="04-settings-2fa-setup-dialog: Dialog: Set up two-factor authentication (QR step)" width="640">

##### `05-two-factor` — Second-factor prompt after a correct password

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/two-factor` | `/two-factor` | anonymous | full page | 1280x800 |

Verified on screen: sign-in with a 2FA account lands on /two-factor; heading Two-factor check; 6-digit code input.

<img src="docs/test-snapshots/05-two-factor.png" alt="05-two-factor: Second-factor prompt after a correct password" width="640">

#### guest pages: /public, /public/[id], /s/[token]

##### `06-public` — Public file listing for guests

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/public` | `/public` | anonymous | full page | 1280x800 |

Verified on screen: heading Public files; the member's PUBLIC file is listed; no sign-in required.

<img src="docs/test-snapshots/06-public.png" alt="06-public: Public file listing for guests" width="640">

##### `07-public-file` — Public file page with inline PDF preview

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/public/[id]` | `/public/0b163129-e8e9-4315-afd2-9644a0af324a` | anonymous | full page | 1280x800 viewport, captured at 1280x999 |

Verified on screen: heading is the file name; preview and download offered to guests.

<img src="docs/test-snapshots/07-public-file.png" alt="07-public-file: Public file page with inline PDF preview" width="640">

##### `08-share-link-locked` — Share link: password gate

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/s/[token]` | `/s/EMWxu7v80moc5N7B5M28OGQN2UrnhDDEgDeA8s3AmBY` | anonymous | full page | 1280x800 |

Verified on screen: file name shown; password field This link is password protected; content withheld until unlocked.

<img src="docs/test-snapshots/08-share-link-locked.png" alt="08-share-link-locked: Share link: password gate" width="640">

##### `09-share-link-open` — Share link: unlocked file

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/s/[token]` | `/s/EMWxu7v80moc5N7B5M28OGQN2UrnhDDEgDeA8s3AmBY` | anonymous | full page | 1280x800 viewport, captured at 1280x878 |

Verified on screen: correct password accepted; PDF rendered in iframe titled Handbook.pdf.

<img src="docs/test-snapshots/09-share-link-open.png" alt="09-share-link-open: Share link: unlocked file" width="640">

#### file browser: /files and its dialogs

##### `10-files-root` — My Files root, list view

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files` | `/files` | member | full page | 1280x800 |

Verified on screen: folders Projects, Photos, Public listed; root files listed with size and date; Upload File and New folder actions.

<img src="docs/test-snapshots/10-files-root.png" alt="10-files-root: My Files root, list view" width="640">

##### `11-files-folder` — Folder listing with breadcrumbs

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files?folderPath=/Projects` | `/files?folderPath=%2FProjects` | member | full page | 1280x800 |

Verified on screen: heading Projects; docx, md and csv files listed; breadcrumb back to My Files.

<img src="docs/test-snapshots/11-files-folder.png" alt="11-files-folder: Folder listing with breadcrumbs" width="640">

##### `12-files-grid` — Grid view with thumbnails

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files?folderPath=/Photos` | `/files?folderPath=%2FPhotos` | member | full page | 1280x800 |

Verified on screen: Grid view pressed; no table rendered; image tiles shown.

<img src="docs/test-snapshots/12-files-grid.png" alt="12-files-grid: Grid view with thumbnails" width="640">

##### `13-files-upload-dialog` — Dialog: Upload Files

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files` | `/files` | member | element | 1280x1400 |

Verified on screen: Destination folder combobox on My Files; live permission check You can upload here; Selected (2 files) listing Kickoff agenda.txt and Logo.png; Visibility Private, Access Password (optional, 4–8 characters), Auto Expiration Never expires.

<img src="docs/test-snapshots/13-files-upload-dialog.png" alt="13-files-upload-dialog: Dialog: Upload Files" width="360">

##### `14-files-upload-tray` — Background upload tray

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files` | `/files` | member | viewport | 1280x800 |

Verified on screen: dialog closes as soon as uploading starts; tray region Uploads shows 2 uploads complete and the toast 2 files uploaded; listing refreshes with Kickoff agenda.txt and Logo.png.

<img src="docs/test-snapshots/14-files-upload-tray.png" alt="14-files-upload-tray: Background upload tray" width="640">

##### `15-files-new-folder-dialog` — Dialog: New folder (with dedicated-folder settings)

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files` | `/files` | member | viewport | 1280x800 |

Verified on screen: Name field filled with Contracts; Create enabled; Dedicated folder (optional) disclosure collapsed.

<img src="docs/test-snapshots/15-files-new-folder-dialog.png" alt="15-files-new-folder-dialog: Dialog: New folder (with dedicated-folder settings)" width="640">

##### `16-files-row-menu` — Row actions menu

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files` | `/files` | member | viewport | 1280x800 |

Verified on screen: menu opened from Actions for Meeting notes.txt; Download, Configure, Rename, Move, Visibility, Share, Replace items; Delete set apart in red.

<img src="docs/test-snapshots/16-files-row-menu.png" alt="16-files-row-menu: Row actions menu" width="640">

##### `17-files-viewer` — Slide viewer over the listing

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files?preview=[id]` | `/files?preview=0902a892-4b03-42f5-ab4c-823c844fde6e` | member | viewport | 1280x800 |

Verified on screen: dialog named after the file, subtitle n of N · size · type; plain text rendered in place; ?preview=<id> in the URL; Previous/Next, Download, Open in new tab, Details and Close actions.

<img src="docs/test-snapshots/17-files-viewer.png" alt="17-files-viewer: Slide viewer over the listing" width="640">

#### file detail: /files/[id] tabs and dialogs, /view/[id]

##### `18-detail-overview` — Overview tab with Word preview

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files/[id]` | `/files/e35ff4a8-12cb-49b5-823a-6dc04ef94ed0` | member | full page | 1280x800 viewport, captured at 1280x1992 |

Verified on screen: heading is the file name with its id and Private badge; docx rendered in the browser: heading, paragraph, table, embedded image, links; Owner, Size, MIME Type, Created, Last Modified and Virtual Path cards; Tags and Mentions panel, SHA-256 and Compress File.

<img src="docs/test-snapshots/18-detail-overview.png" alt="18-detail-overview: Overview tab with Word preview" width="640">

##### `19-detail-versions` — Versions tab

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files/[id]` | `/files/e35ff4a8-12cb-49b5-823a-6dc04ef94ed0` | member | full page | 1280x800 |

Verified on screen: Versions tab selected; Version History: Version 1 marked Current with size and age; No previous versions empty state.

<img src="docs/test-snapshots/19-detail-versions.png" alt="19-detail-versions: Versions tab" width="640">

##### `20-detail-sharing` — Sharing tab

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files/[id]` | `/files/e35ff4a8-12cb-49b5-823a-6dc04ef94ed0` | member | full page | 1280x800 viewport, captured at 1280x1128 |

Verified on screen: Sharing tab selected, People sub-tab (Links, Email beside it); Private Link card with Change Visibility and Config Gating; Grant Access person search with role and expiry; Explicit Access Grants empty state and Groups share row.

<img src="docs/test-snapshots/20-detail-sharing.png" alt="20-detail-sharing: Sharing tab" width="640">

##### `21-detail-notes` — Notes tab

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files/[id]` | `/files/e35ff4a8-12cb-49b5-823a-6dc04ef94ed0` | member | full page | 1280x800 viewport, captured at 1280x868 |

Verified on screen: Notes tab selected; Collaborative Notes header with Note History; File Note editor, Save enabled after edits (Ctrl+S).

<img src="docs/test-snapshots/21-detail-notes.png" alt="21-detail-notes: Notes tab" width="640">

##### `22-detail-share-links` — Sharing › Links (password link created earlier)

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files/[id]` | `/files/badc75da-e04c-47bb-ad70-152a5c58c83d` | member | full page | 1280x800 |

Verified on screen: Share by link card with New link; Vendor review listed with Active and Password badges, URL, open/download counts and expiry; copy, QR and more actions.

<img src="docs/test-snapshots/22-detail-share-links.png" alt="22-detail-share-links: Sharing › Links (password link created earlier)" width="640">

##### `23-detail-markdown` — Markdown preview with embedded images

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files/[id]` | `/files/60367443-73c2-4f2f-8b5d-b668e6d3808d` | member | full page | 1280x800 viewport, captured at 1280x1894 |

Verified on screen: GFM rendered: heading, paragraphs, table; embedded data: PNG (blue) and SVG (green) images displayed; Preview / Source toggle; metadata cards and SHA-256.

<img src="docs/test-snapshots/23-detail-markdown.png" alt="23-detail-markdown: Markdown preview with embedded images" width="640">

##### `24-detail-replace-dialog` — Dialog: Replace File Binary

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files/[id]` | `/files/2d0c74e4-6ea6-4409-a571-59f33ece817c` | member | viewport | 1280x800 |

Verified on screen: Destructive Action warning naming Budget 2026.csv; current content kept in the Versions tab; Click to select new file (size cap 2 GiB); Replace Binary disabled until a file is chosen.

<img src="docs/test-snapshots/24-detail-replace-dialog.png" alt="24-detail-replace-dialog: Dialog: Replace File Binary" width="640">

##### `25-view` — Standalone full-window preview (Open in new tab)

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/view/[id]` | `/view/2d0c74e4-6ea6-4409-a571-59f33ece817c` | member | full page | 1280x800 |

Verified on screen: CSV rendered as a table with row numbers; file name, size and type with Back and Download; no sidebar or top bar.

<img src="docs/test-snapshots/25-view.png" alt="25-view: Standalone full-window preview (Open in new tab)" width="640">

##### `26-detail-not-found` — Unknown or inaccessible file

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files/[id]` | `/files/00000000-0000-0000-0000-000000000000` | member | full page | 1280x800 |

Verified on screen: Page not found inside the app shell instead of an error page; same message for missing and inaccessible files; Go to your files action.

<img src="docs/test-snapshots/26-detail-not-found.png" alt="26-detail-not-found: Unknown or inaccessible file" width="640">

#### collections: /recent, /starred, /shared, /search, /trash, /storage

##### `27-recent` — Recently uploaded files

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/recent` | `/recent` | member | full page | 1280x800 viewport, captured at 1280x882 |

Verified on screen: heading Recent; files uploaded, opened or edited in the last 30 days; image thumbnails loaded.

<img src="docs/test-snapshots/27-recent.png" alt="27-recent: Recently uploaded files" width="640">

##### `28-starred` — Starred files

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/starred` | `/starred` | member | full page | 1280x800 |

Verified on screen: heading Starred; Team photo.png starred from its detail page, star marker in the row.

<img src="docs/test-snapshots/28-starred.png" alt="28-starred: Starred files" width="640">

##### `29-shared` — Shared › With me

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/shared` | `/shared` | member | full page | 1280x800 |

Verified on screen: heading Shared; Partner brief.txt shared by E2E alice with Viewer access; With me / By me tabs with counts; Filter by name.

<img src="docs/test-snapshots/29-shared.png" alt="29-shared: Shared › With me" width="640">

##### `30-search` — Full-text search results with filters

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/search?q=notes` | `/search?q=notes` | member | full page | 1280x800 |

Verified on screen: heading Search; query notes returns 2 results: Meeting notes.txt and Field notes.md; Filters: Date uploaded, tags, Uploaded by, File type.

<img src="docs/test-snapshots/30-search.png" alt="30-search: Full-text search results with filters" width="640">

##### `31-trash` — Recycle Bin

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/trash` | `/trash` | member | full page | 1280x800 |

Verified on screen: heading Recycle Bin with the 30-day retention notice; Old draft.txt (deleted from its row menu) with time left; Delete and Restore actions.

<img src="docs/test-snapshots/31-trash.png" alt="31-trash: Recycle Bin" width="640">

##### `32-storage` — Storage usage

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/storage` | `/storage` | member | full page | 1280x800 viewport, captured at 1280x1824 |

Verified on screen: heading Storage; usage donut: files, recycle bin, versions; By type bars; Upload activity for 30 days; Largest files and Duplicate files.

<img src="docs/test-snapshots/32-storage.png" alt="32-storage: Storage usage" width="640">

#### people: /notifications, /groups

##### `33-notifications` — Notification inbox

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/notifications` | `/notifications` | member | full page | 1280x800 |

Verified on screen: heading Notifications with Mark all read; All / Unread (2) tabs; unread share notification from alice for Partner brief.txt; share link Vendor review was opened, from the guest step.

<img src="docs/test-snapshots/33-notifications.png" alt="33-notifications: Notification inbox" width="640">

##### `34-groups` — Groups (member view)

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/groups` | `/groups` | member | full page | 1280x800 |

Verified on screen: heading Groups; All groups (0) with filter, No groups yet; member panel: Select a group to see its members; no create action for non-admins.

<img src="docs/test-snapshots/34-groups.png" alt="34-groups: Groups (member view)" width="640">

#### settings: /settings sections

##### `35-settings-profile` — Profile section

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/settings?tab=profile` | `/settings?tab=profile` | member | full page | 1280x800 viewport, captured at 1280x1031 |

Verified on screen: Profile is aria-current in Settings sections; Public profile: Upload picture, Full name, Username; Account details: email (cannot be changed), role VIEWER, member since, user ID.

<img src="docs/test-snapshots/35-settings-profile.png" alt="35-settings-profile: Profile section" width="640">

##### `36-settings-appearance` — Appearance section

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/settings?tab=appearance` | `/settings?tab=appearance` | member | full page | 1280x800 viewport, captured at 1280x1216 |

Verified on screen: Appearance is aria-current in Settings sections; color mode Light / Dark / System (System selected); Light theme and Dark theme palettes, Classic selected in both.

<img src="docs/test-snapshots/36-settings-appearance.png" alt="36-settings-appearance: Appearance section" width="640">

##### `37-settings-security` — Security section

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/settings?tab=security` | `/settings?tab=security` | member | full page | 1280x800 viewport, captured at 1280x1227 |

Verified on screen: Security is aria-current in Settings sections; Password change (at least 12 characters, sign out other devices); Two-factor authentication Off with Turn on; Active sessions with This device; Sign out of this device.

<img src="docs/test-snapshots/37-settings-security.png" alt="37-settings-security: Security section" width="640">

##### `38-settings-integrations` — Integrations section

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/settings?tab=integrations` | `/settings?tab=integrations` | member | full page | 1280x800 |

Verified on screen: Integrations is aria-current in Settings sections; No integrations available: Google Drive sync is not configured in the test environment.

<img src="docs/test-snapshots/38-settings-integrations.png" alt="38-settings-integrations: Integrations section" width="640">

#### admin consoles: users, jobs, audit, recycle bin

##### `39-admin-users` — User directory

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/admin/users` | `/admin/users` | admin | full page | 1280x800 |

Verified on screen: heading Users & Accounts; users with role badge, 2FA badge, storage and role select; Add user and search.

<img src="docs/test-snapshots/39-admin-users.png" alt="39-admin-users: User directory" width="640">

##### `40-admin-add-user-dialog` — Dialog: Add user

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/admin/users` | `/admin/users` | admin | viewport | 1280x800 |

Verified on screen: Full name, Email, Username (optional), Initial password (at least 12 characters), Role Viewer; Create account disabled until the form is valid.

<img src="docs/test-snapshots/40-admin-add-user-dialog.png" alt="40-admin-add-user-dialog: Dialog: Add user" width="640">

##### `41-admin-jobs` — Background jobs

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/admin/jobs` | `/admin/jobs` | admin | full page | 1280x800 viewport, captured at 1280x1048 |

Verified on screen: heading Background Jobs Console; System Telemetry, Active Workers and Dead Letter Queue cards; All / Pending / Running / Completed / Failed / DLQ tabs; THUMBNAIL jobs from this run's image uploads.

<img src="docs/test-snapshots/41-admin-jobs.png" alt="41-admin-jobs: Background jobs" width="640">

##### `42-admin-audit` — Audit log

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/admin/audit` | `/admin/audit` | admin | full page | 1280x800 viewport, captured at 1280x1195 |

Verified on screen: heading Security Audit Logs; Filters: Actor, Target ID, Action type, Start and End date; paged log with timestamp, actor, action and target (this run's uploads, shares, deletes).

<img src="docs/test-snapshots/42-admin-audit.png" alt="42-admin-audit: Audit log" width="640">

##### `43-admin-recycle-bin` — System-wide recycle bin

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/admin/recycle-bin` | `/admin/recycle-bin` | admin | full page | 1280x800 |

Verified on screen: heading Recycle Bin; deleted files of every user with an Owner column (the member's Old draft.txt); Delete and Restore actions.

<img src="docs/test-snapshots/43-admin-recycle-bin.png" alt="43-admin-recycle-bin: System-wide recycle bin" width="640">

##### `44-admin-navigation` — Sidebar with the Admin section

| Route | URL visited | Account | Scope | Size |
|---|---|---|---|---|
| `/files` | `/files` | admin | viewport | 1280x800 |

Verified on screen: Admin group with Users & Roles, Recycle Bin, Jobs and Audit links (hidden for members, see 10-files-root).

<img src="docs/test-snapshots/44-admin-navigation.png" alt="44-admin-navigation: Sidebar with the Admin section" width="640">
