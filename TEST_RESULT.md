# Test Result Report — anticloud

| Field | Value |
|---|---|
| Report ID | TR-2026-12-07-01, revision 3 |
| System under test | anticloud `0.1.0`, branch `main` at `17bd3f9` (all changes committed and pushed, see §8) |
| Test campaign | Phase A: regression after 20 feature commits (`926a84c`…`59ca753`) landed since the last green run (2026-12-05). Phase B: closing the coverage gaps found in phase A (§7.1). Phase C: browser tests with real document fixtures (`.docx`, Markdown with embedded images) |
| Execution date | 2026-12-07, 09:43 – 12:43 UTC (16:43 – 19:43 WIB) |
| Entry point | `bun run test` → `scripts/test-runner.ts` (single command, all suites) |
| Execution host | Local workstation, disposable Docker services |
| **Final verdict** | **PASSED — 2,389 / 2,389 tests, 0 failed, 0 skipped, 0 flaky (iteration 11)** |

---

## 1. Executive summary

The full suite was re-run against the tip of `main`. The first iteration failed **67** tests and could not run the e2e suite at all (**87 skipped**). Over five iterations (phase A), every failure was traced to a root cause and fixed, ending in a clean run of 2,201 tests. Phase B (iterations 6–9) then added focused tests for every module listed as a gap in §7.1. Those tests exposed two more product defects (D-13, D-14), both fixed. Phase C (iterations 10–11) added a Playwright spec that previews a real Word document and a Markdown file with embedded images, built from reviewable fixtures. The final run was a clean single execution of all four suites:

| Suite | Files | Tests | Passed | Failed | Skipped | Duration |
|---|---:|---:|---:|---:|---:|---:|
| Unit (Vitest, node) | 29 | 885 | 885 | 0 | 0 | 4.2 s |
| Integration (Vitest, real Postgres/Redis/MinIO) | 47 | 575 | 575 | 0 | 0 | 236.7 s |
| Components (Vitest, jsdom + Testing Library) | 67 | 833 | 833 | 0 | 0 | 69.6 s |
| End-to-end (Playwright, Chromium, production build) | 13 | 96 | 96 | 0 | 0 | 340.6 s |
| **Total** | **156** | **2,389** | **2,389** | **0** | **0** | **11 min 37 s** wall |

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
| **11** | **12:31:58** | **`bun run test`** | **2,389** | **2,389** | **0** | **0** | **PASSED** |

### Section matrix (status / duration)

| Section | It. 1 | It. 2 | It. 3 | It. 4 | It. 5 | It. 8 | It. 9 | It. 10 | It. 11 |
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

---

## 9. Risks & observations

1. **Shared e2e database state.** Specs share one database and one worker, and the rate limits are per account (the D-10 trigger). The trash search label depends on how many deleted rows exist, so the e2e selectors accept both states. Keep new specs to unique folders and names (`uid()`), as the existing helpers do.
2. **Windows process semantics.** Any new `spawn(..., { shell: true })` in the test harness must end its process tree. The runner guard catches stray queue consumers but not other orphans (for example a server holding port 3100).
3. **Browser revision drift.** Handled automatically now. The first run after a Playwright bump downloads about 250 MB.
4. **Radix + jsdom.** Submenus are driven by keyboard in component tests, because pointer-grace geometry doesn't exist in jsdom. Real pointer behaviour is still exercised in e2e.
5. **Parallel CPU load in component tests.** Heavy jsdom renders can exceed the 5 s default when unit and components run together (D-15). Give large-DOM tests an explicit timeout rather than shrinking what they check.
6. **Stubbed renderers.** `docx-preview`/`pptx-preview` output is stubbed in component tests. A `docx-preview` upgrade is now caught by the phase C e2e spec (it selects `section.docx`), but a `pptx-preview` upgrade still isn't (§7.2).
7. **Fixture drift.** The fixture sizes in `document-previews.spec.ts` must match `DOCX_IMAGE`/`MD_IMAGES` in `build-fixtures.ts`. After changing the generator, rebuild the fixtures and update both.

---

## 10. Exit criteria

| Criterion | Status |
|---|---|
| All suites executed in one clean `bun run test` run | ✅ It. 5 (phase A), It. 9 (phase B), It. 11 (phase C) |
| 0 failed, 0 skipped, no retries | ✅ |
| Every failure root-caused and classified | ✅ D-01 … D-17 |
| Product defects fixed with a regression test | ✅ D-10, D-13, D-14 |
| Every §7.1 coverage gap has focused tests | ✅ 8/8 modules |
| Office/Markdown previews verified with real files in a browser | ✅ `.docx` + Markdown (PPTX/XLSX: see §7.2) |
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
bun run test --only=e2e --filter=viewer          # builds first (no --no-build)
bun run test --only=e2e --no-build --filter=document-previews

# Rebuild the e2e document fixtures (deterministic output)
bun tests/e2e/fixtures/build-fixtures.ts
bunx vitest run --project components tests/components/markdown-preview.test.tsx
bun run test --only=integration --filter=tests/integration/files/api/replace-versions.test.ts --no-services

# Stop the test containers afterwards
bun run test:services:down
```

Artifacts from the final run: `test-results/REPORT.md`, `test-results/report.json`, `test-results/vitest-{unit,integration,components}.json`, `test-results/playwright.json`, `playwright-report/index.html`.
