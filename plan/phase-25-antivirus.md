# Phase 25 — Antivirus Scanning (ClamAV)

**Goal:** Every stored binary gets scanned by ClamAV in the background after it lands in MinIO. Infected content can't be downloaded, previewed, zipped, shared, compressed or pushed to Drive. Uploads stay fast, and a ClamAV outage never breaks an upload.

**Depends on:** Phase 12 (job queue), 13 (versions), 21 (notifications), 23 (checksums), 24 (Drive sync guard). **Unlocks:** —

---

## 1. Architecture

```mermaid
flowchart LR
  U[Browser] -- stream --> W[Next.js upload route]
  W -- putObjectCompensated --> M[(MinIO)]
  W -- File row scanStatus=PENDING --> P[(Postgres)]
  W -- enqueueJob VIRUS_SCAN {objectKey} --> R[(Redis queue)]
  R --> K[worker.ts]
  K -- getObjectStream --> M
  K -- INSTREAM over TCP :3310 --> C[clamav container<br/>clamd + freshclam]
  K -- verdict by objectKey --> P
  K -- SECURITY notification + audit --> P
  D[Download / share / zip / preview routes] -- scanBlock() --> P
```

- **Where scanning runs:** only in the **worker**. The web app never talks to clamd, except an optional health ping for `/api/metrics`.
- **Transport:** clamd's `INSTREAM` command over TCP, using `node:net` and no new npm dependency. Bytes go MinIO → worker → clamd as a stream. Nothing is buffered in full or written to disk.
- **Verdict key = `objectKey`, not `fileId`.** `objectKey` is unique on both `File` and `FileVersion`, and the key moves with the content (replace → version snapshot, restore → back to File, promote-derivative swap). A verdict therefore always lands on whichever row holds that content *now*, so a replace that finishes during a scan never loses the result. This is the same race-safety idea as `generateThumbnail`'s `updateMany where objectKey`, made total.
- **Why background, not inline:** a 2 GiB scan takes minutes. Inline scanning would tie the upload request to clamd's uptime and its signature reloads.

## 2. Decisions

| # | Decision | Choice | Why |
|---|----------|--------|-----|
| D1 | Enable switch | Scanning is on only when `CLAMAV_HOST` is set (same pattern as `googleDriveEnabled`) | Dev and test installs run without a 1.5 GB container |
| D2 | Content not scanned yet (`PENDING`/`FAILED`) | `CLAMAV_STRICT=true` (default): only the uploader of that content can fetch it until it is `CLEAN`. `false`: everyone can fetch it, and only `INFECTED` is blocked | Strict is the safe default for an intranet file share. The uploader already holds the bytes |
| D3 | `INFECTED` | Blocked for **everyone**, including the owner and SUPERADMIN. The row and object are kept for review; nothing is auto-deleted | False positives happen. A SUPERADMIN can release or delete it from the quarantine page (25.7) |
| D4 | Too large to scan | `SKIPPED` (served, with a "Not scanned (too large)" badge). Cap is `CLAMAV_MAX_SCAN_MB` (default 512) | clamd memory and time grow with size. Blocking big files would break video and backups |
| D5 | Legacy rows (before this phase) | `scanStatus = null` = never scanned → served (no badge for other users). Backfill (25.8) queues them | Avoids a migration that blocks every existing file |
| D6 | Scanning switched off later | Gate ignores `PENDING`/`FAILED`; `INFECTED` stays blocked | A missing scanner must not strand content, but known malware stays blocked |
| D7 | Encrypted archives / PUA | clamd defaults (`AlertEncrypted no`, `DetectPUA no`) | Password-protected ZIPs are normal business files |
| D8 | Signature drift (a `CLEAN` file later matches new signatures) | Manual: admin rescan + `backfill:scans --all`. No scheduled rescan this phase | See §10 (deferred) |

## 3. Scan state machine

```
           enqueue                 OK                      FOUND
 (null) ───────────▶ PENDING ─────────────▶ CLEAN    PENDING ───────▶ INFECTED
                       │  size > cap / clamd "size limit"   │
                       ├────────────────────────────▶ SKIPPED
                       │  last attempt failed (clamd down, timeout)
                       └────────────────────────────▶ FAILED ──rescan──▶ PENDING
 INFECTED ──admin release──▶ CLEAN (audited)      any ──content replaced──▶ PENDING (new key)
```

## 4. Configuration

### 4.1 App env (`lib/env.ts`, `.env.example`, `.env.docker.example`)

| Var | Type / default | Notes |
|-----|----------------|-------|
| `CLAMAV_HOST` | string, optional (empty = unset) | e.g. `clamav` (compose) or `127.0.0.1` (local). Unset = scanning off |
| `CLAMAV_PORT` | int, default `3310` | |
| `CLAMAV_TIMEOUT_MS` | int, default `60000` | **Idle** socket timeout (no bytes in either direction), not total scan time |
| `CLAMAV_MAX_SCAN_MB` | int, default `512`, max `2048` | Must be ≤ clamd `StreamMaxLength` / `MaxFileSize` / `MaxScanSize` |
| `CLAMAV_STRICT` | stringbool, default `true` | D2 |

Export `clamavEnabled = !!env.CLAMAV_HOST` next to `googleDriveEnabled`.

### 4.2 clamd (`docker/clamav/clamd.conf`, mounted read-only at `/etc/clamav/clamd.conf`)

Start from the image's own file (`docker run --rm clamav/clamav:<tag> cat /etc/clamav/clamd.conf`) so its `LocalSocket`/`Foreground` settings, which the image's health check relies on, stay intact. Then set:

```
TCPSocket 3310
TCPAddr 0.0.0.0
StreamMaxLength 2100M      # ≥ CLAMAV_MAX_SCAN_MB; the app cap is the real limit
MaxFileSize 2100M
MaxScanSize 2100M
MaxThreads 4
ReadTimeout 120
ConcurrentDatabaseReload no  # 'yes' doubles RAM (~3 GB) during freshclam reloads
```

> clamd TCP has **no authentication** (anyone who can connect can send `SHUTDOWN`). Never publish 3310 in production. Keep it on `anticloud-net` only.

### 4.3 Resources
- RAM: ~1.2–1.6 GB resident for the signature DB. Reserve 2 GB (`mem_limit: 2g`).
- Disk: ~400 MB named volume `clamav-db` at `/var/lib/clamav`, kept across restarts so freshclam doesn't re-download.
- First boot: freshclam downloads the DB (1–5 min) before clamd listens. Jobs retry with backoff until it is up (§6.3).

## 5. clamd protocol (`lib/clamav.ts`)

```
→ "zINSTREAM\0"
→ [uint32 BE len][bytes]  … repeated, each chunk ≤ 64 KiB
→ [0x00000000]            end of stream
← "stream: OK\0"
← "stream: Win.Test.EICAR_HDB-1 FOUND\0"
← "INSTREAM size limit exceeded. ERROR\0"   (clamd may close early → EPIPE on our write)
→ "zPING\0"    ← "PONG\0"
→ "zVERSION\0" ← "ClamAV 1.4.1/27490/Tue Dec 16 09:24:01 2026\0"
```

API (no class, three functions):
- `scanStream(stream: Readable): Promise<{ result: "clean" } | { result: "infected"; signature: string } | { result: "too_large" }>`. Respects socket backpressure (`write()` false → await `drain`). On EPIPE/ECONNRESET it stops writing and still reads the reply. Applies the idle timeout via `socket.setTimeout`. Throws on connection errors, timeouts and unknown replies, so the job retries.
- `pingClamd(): Promise<boolean>`: 2 s timeout, never throws.
- `clamdVersion(): Promise<string>`: stored as `scanEngine` (engine/DB version: tells you which signatures cleared a file).

## 6. Steps (agent actions)

### 25.1 — Infrastructure & env
- `docker-compose.yml`: service `clamav` (`clamav/clamav:<pinned 1.4.x tag>`, `restart: unless-stopped`, volume `clamav-db:/var/lib/clamav`, mount `./docker/clamav/clamd.conf:/etc/clamav/clamd.conf:ro`, `mem_limit: 2g`, network `anticloud-net`, **no `ports`**, healthcheck `clamdcheck.sh`, `start_period: 300s`). The worker gets `depends_on: clamav: condition: service_started`. Use *started*, not *healthy*, so thumbnails and other jobs aren't held back while the DB downloads.
- `docker-compose.local.yml`: same service on `127.0.0.1:13310:3310` (follows the existing port-offset convention).
- `docker/clamav/clamd.conf` per §4.2.
- `lib/env.ts` vars + `clamavEnabled` per §4.1. Add them to `.env.example` / `.env.docker.example` (empty `CLAMAV_HOST` in `.env.example`, `CLAMAV_HOST=clamav` in docker).
- **Accept:** `docker compose up -d clamav` turns healthy; `printf 'zPING\0' | nc 127.0.0.1 13310` prints `PONG` (local compose); the app boots with `CLAMAV_HOST` unset.

### 25.2 — Schema
- `enum ScanStatus { PENDING CLEAN INFECTED SKIPPED FAILED }`.
- `File`: `scanStatus ScanStatus?` (null = never scanned, D5), `scanSignature String?`, `scannedAt DateTime?`, `scanEngine String?`, `@@index([scanStatus])` (quarantine list + backfill).
- `FileVersion`: `scanStatus ScanStatus?`, `scanSignature String?`, `scannedAt DateTime?`, `scanEngine String?`.
- `JobType.VIRUS_SCAN`.
- `lib/notify.ts`: add `"SECURITY"` to `NotificationType` (string column, no migration).
- `lib/result.ts`: codes `SCAN_PENDING` and `INFECTED`, both HTTP 423, with static helpers.
- User runs `bunx prisma migrate dev` / `generate`.
- **Accept:** migration only adds nullable columns, an enum and an enum value; existing rows read `scanStatus = null`.

### 25.3 — clamd client
- `lib/clamav.ts` per §5.
- One runnable check: `tests/unit/lib/clamav.test.ts` against a fake clamd (`net.createServer`). It checks that the received frames reconstruct the exact bytes plus the zero terminator, and covers `OK` → clean, `… FOUND` → infected with signature, size-limit reply after early close → too_large, a silent server → timeout throws, refused connection → throws.
- **Accept:** the unit test passes; nothing else imports `node:net`.

### 25.4 — Scan job & producers
- `lib/scan.ts`:
  - `queueScan(objectKey)`: no-op when `!clamavEnabled`; otherwise `enqueueJob({ type: "VIRUS_SCAN", payload: { objectKey }, maxAttempts: 8 })`. Existing backoff 15 s → 15 min ≈ 30 min of retries, enough to cover a cold freshclam boot.
  - `initialScanStatus()`: returns `"PENDING"` when enabled, else `null`. Every row that gets new content uses it.
  - `scanObject(objectKey, { lastAttempt })`: the job handler.
    1. Find the holder: `File` by `objectKey`, otherwise `FileVersion` by `objectKey`. If neither exists: if `statObject` succeeds, the key is mid-swap (promote-derivative transaction), so **throw to retry**; if the object is gone, return `{ skipped: "deleted" }`.
    2. Holder size > `CLAMAV_MAX_SCAN_MB` → write `SKIPPED`.
    3. `scanStream(await getObjectStream(objectKey))`, then write `CLEAN` / `INFECTED` (+ signature) / `SKIPPED` along with `scannedAt` and `scanEngine` (from `clamdVersion()`, cached for 1 h in memory).
    4. Write with `updateMany({ where: { objectKey } })` on `File`, and if that matched 0 rows, on `FileVersion`. This is the race-safe step (§1).
    5. On a thrown error with `lastAttempt` → write `FAILED`, then rethrow so the job goes `DEAD_LETTER` as usual.
    6. After writing to a `File`: `bustFileMeta(id)`. If `INFECTED`: `notify` the content uploader, the owner and all SUPERADMINs (`type: "SECURITY"`, `fileId`), with message `"<name>" was flagged by the antivirus scanner (<signature>) and blocked.`; `recordAudit({ actorId: null, action: "file.scan.infected", targetType: "file", metadata: { signature, objectKey, scanEngine } })`. If `CLEAN` and the file has a `driveLink`: `queueDriveSyncFiles(id)` (see 25.5).
  - `worker.ts`: `case "VIRUS_SCAN"` → `scanObject(payload.objectKey, { lastAttempt: job.attempts + 1 >= job.maxAttempts })`.
- Producers. Set `scanStatus: initialScanStatus()` on the row, then `queueScan(key)` as an independent follow-up that never fails the request:
  - `app/api/files/upload/route.ts`: in `db.file.create` and in the `followUps` `Promise.allSettled`.
  - `app/api/s/[token]/upload/route.ts`: same.
  - `lib/versions.ts` `replaceFileContent`: new content → `scanStatus: initialScanStatus()`, scan fields cleared on File; the `FileVersion` snapshot **copies** the outgoing scan fields (as it already copies `sha256`); `queueScan(input.newObjectKey)` in `afterContentChange`.
  - `lib/versions.ts` `restoreFileVersion`: File takes the target's scan fields; the snapshot copies the outgoing ones; queue a scan only if the restored status is `null` (legacy) and scanning is enabled.
  - `lib/compression.ts`: derivative row → `initialScanStatus()` + `queueScan(newKey)`.
  - `actions/compress.ts` promote-derivative: swap `scanStatus`/`scanSignature`/`scannedAt`/`scanEngine` together with `objectKey` (verdicts follow the key).
  - `scripts/seed.ts`: seeded rows → `initialScanStatus()` + `queueScan`.
- Upload JSON response adds `scanStatus` (the upload tray can show "Scanning…").
- **Accept:** uploading a file creates a `VIRUS_SCAN` job; seconds later the row is `CLEAN` with `scanEngine` set. Replacing a file while its first scan runs leaves the verdict on the `FileVersion` row and a fresh `PENDING` on `File`.

### 25.5 — Enforcement (single gate, every content path)
- `lib/scan.ts`:
  - `scanBlock(content: { scanStatus; contentUploadedById? | uploadedById? }, viewerId?: string | null): "INFECTED" | "SCAN_PENDING" | null`. Rules, in order: `INFECTED` → `"INFECTED"` (always, D3/D6). `PENDING`/`FAILED` and `clamavEnabled` and `CLAMAV_STRICT` and viewer ≠ uploader → `"SCAN_PENDING"`. Otherwise `null`.
  - `assertServable(...)`: throws `AppError.infected()` / `AppError.scanPending()`.
- Apply it right after the existing access check in each path. Never before the check, so a 423 can't leak whether a file exists to callers without access (they keep getting 404):

| Path | File | Behavior when blocked |
|------|------|-----------------------|
| Download / inline / Range | `app/api/files/[id]/route.ts` | 423 JSON (`SCAN_PENDING` / `INFECTED`) |
| List preview / thumbnail (`?preview=1`) | same | 404 (UI falls back to the type icon, as it does today) |
| Permanent URL | `app/api/files/p/[token]/route.ts` | 423 |
| Share link file | `app/api/s/[token]/route.ts` | 423 (+ notice on the share page UI) |
| Share link folder ZIP | `app/api/s/[token]/zip/route.ts` | Entry skipped |
| Sync bulk ZIP | `app/api/files/bulk-download/route.ts` | Manifest `[EXCLUDED] name: Blocked by antivirus` / `Awaiting virus scan` |
| Async bulk ZIP | `worker.ts` `buildBulkArchive` | Same manifest lines |
| Version download | `app/api/files/[id]/versions/[versionId]/route.ts` | 423 (uses the version's own scan fields + `uploadedById`) |
| Compression | `lib/compression.ts` `compressFile` | Throws `"File is blocked by antivirus"` (no retry value; set job `maxAttempts` as is) |
| Drive push | `lib/google-drive.ts` `createWithContent` / `updateContent` callers | Skip the content upload while blocked (job succeeds as a no-op); `afterContentChange` queues Drive sync only when `!clamavEnabled`, otherwise 25.4 step 6 queues it on `CLEAN` |

- `ZipWriter.addObject` callers pass only servable files, so `lib/zip-stream.ts` itself stays unchanged.
- Avatars are out of scope (re-encoded by sharp, not user-served binaries).
- One runnable check: `tests/unit/lib/scan.test.ts`, a table test of `scanBlock` over status × strict × enabled × viewer.
- **Accept:** with a row forced to `INFECTED`, every path in the table blocks it (owner and SUPERADMIN included); with `PENDING` + strict, only the uploader downloads it; with `CLAMAV_HOST` unset, `PENDING` files download normally.

### 25.6 — UI
- Read the Next.js 16 docs in `node_modules/next/dist/docs/` before touching pages or server actions.
- `components/scan-status-badge.tsx`: shadcn `Badge` + lucide icons. `PENDING` "Scanning…" (`Loader2` spin), `INFECTED` "Blocked: malware" (destructive), `FAILED` "Scan failed", `SKIPPED` "Not scanned". **No badge for `CLEAN` or `null`.** Use existing tokens and colors; don't edit `components/ui/*`.
- Add `scanStatus` (+ `scanSignature` for the detail view) to the list and meta selects: `lib/file-list.ts`, `components/file-list-types.ts`, `lib/file-meta.ts`, search results.
- `components/file-row.tsx`: badge next to the name.
- `components/file-detail-client.tsx`: shadcn `Alert` (destructive) for `INFECTED` with the signature. Download, open, share-link copy and compress actions are disabled with a tooltip when `scanBlock` ≠ null for the current viewer. While `PENDING`, poll `getScanStatus(fileId)` (server action in `actions/scan-status.ts`, read-access checked) every 5 s for up to 10 min, then `router.refresh()` when it settles.
- `components/file-integrity.tsx`: "Antivirus: Clean · ClamAV 1.4.1/27490 · scanned 2 min ago" (or the status), next to SHA-256.
- Share page (`app/s/[token]`): neutral "This file is not available for download right now." for both block reasons (no signature shown to anonymous visitors).
- `components/file-versions-panel.tsx`: badge per version; download disabled when blocked.
- Upload tray: when the response says `PENDING`, the done state reads "Uploaded · scanning for viruses".
- **Accept:** an infected upload shows the destructive alert and disabled actions without a manual reload; clean files look exactly as they do today.

### 25.7 — Admin quarantine & observability
- `app/(app)/admin/quarantine/page.tsx` (+ client table, linked in the admin nav): files with `scanStatus IN (INFECTED, FAILED)`, newest first, showing name, owner, uploader, signature, scanned at and engine.
- `actions/scan.ts` (SUPERADMIN only, Zod-validated ids, each one audited):
  - `rescanFile(fileId)`: set `PENDING` + `queueScan` (`file.scan.rescan`).
  - `releaseFile(fileId)`: false positive → `CLEAN`, keeping `scanSignature` for history (`file.scan.released`, metadata includes the signature). A later replace re-scans as usual.
  - `rescanFailed()`: bulk rescan of `FAILED` (after a clamd outage).
  - Permanent delete reuses the existing `hardDeleteFile` / permanent-delete flow.
- `/api/metrics`: `clamav_up` (`pingClamd`, only when enabled), `files_scan_pending`, `files_infected`, `files_scan_failed` (Prisma `groupBy` on `scanStatus`), in the route's existing exposition format.
- `VIRUS_SCAN` jobs show up in the existing admin jobs console as-is.
- **Accept:** a SUPERADMIN can release, rescan or delete a flagged file from the quarantine page, and each action shows up in the audit log.

### 25.8 — Backfill & docs
- `scripts/backfill-scans.ts` (`bun run backfill:scans`): queues `VIRUS_SCAN` for `File` and `FileVersion` keys with `scanStatus = null`, in batches of 500. Flags: `--all` (also `CLEAN`/`SKIPPED`, to rescan with new signatures) and `--failed`. Sets rows to `PENDING` as it queues them. Exits with a message when `CLAMAV_HOST` is unset.
- `package.json` script entry.
- SETUP.md: ClamAV service, RAM requirement, first-boot delay, the §4.2 port warning, backfill. README: feature + config table rows. `lib/README.md`: `clamav.ts` and `scan.ts`.
- **Accept:** on an existing install, `bun run backfill:scans` moves every legacy row to a final status, and the quarantine page lists anything flagged.

## 7. Test plan

| Level | What | Where |
|-------|------|-------|
| Unit | INSTREAM framing, reply parsing, early close, timeout | `tests/unit/lib/clamav.test.ts` (fake TCP server) |
| Unit | `scanBlock` decision table | `tests/unit/lib/scan.test.ts` |
| Integration | Every route/path in the 25.5 table, using statuses set directly in the DB (no clamd needed) | `tests/integration/files/scan-gate.test.ts`, reusing `tests/helpers/routes.ts` |
| Integration | Verdict by objectKey: lands on File; lands on FileVersion after a mid-scan replace; mid-swap key → retry; deleted object → skip | `tests/integration/files/scan-job.test.ts` with a fake clamd |
| Manual / E2E | Real clamd + EICAR | Local compose. Upload the EICAR test file → `INFECTED`, `Win.Test.EICAR_HDB-1`, alert + notification |

- **EICAR:** never commit the EICAR string to the repo. Windows Defender and most endpoint AV quarantine any file that contains it, including test sources on dev machines. Build it at runtime from two halves, or generate it in the browser devtools for the manual test.
- `docker-compose.test.yml` does **not** get clamd (a heavy image plus a multi-minute DB download). Integration tests use the fake. An optional real-clamd test runs only when `CLAMAV_TEST_HOST` is set.

## 8. Rollout runbook
1. Deploy 25.1 (container only, `CLAMAV_HOST` still unset), and wait for the container to turn healthy.
2. Apply the migration and deploy 25.2–25.7 code with `CLAMAV_HOST` still unset. Behavior doesn't change, because every new row gets `null`.
3. Set `CLAMAV_HOST=clamav`, restart web + worker. New content now gets `PENDING` → scanned.
4. Run `bun run backfill:scans` in the worker container off-hours (scans share the single worker loop, see §9).
5. Watch `files_scan_failed` and `clamav_up`. After a clamd outage, use **Rescan failed** on the quarantine page.
6. Rollback: unset `CLAMAV_HOST`. Pending and failed files unblock (D6); infected stays blocked.

## 9. Risks & ceilings

| Risk | Mitigation / ceiling |
|------|----------------------|
| Single serial worker: a 2 GiB scan (~1–2 min) delays thumbnails and ZIP jobs queued behind it | Acceptable at intranet scale. `// ponytail: one shared job loop; per-type queue key or a dedicated scan worker if scan latency hurts other jobs.` A second worker container is **not** safe today, because `recoverAbandonedJobs` on boot assumes a single worker |
| clamd down or reloading signatures | Jobs retry about 30 min with backoff, then `FAILED`. Strict mode keeps those files blocked for non-uploaders until a rescan |
| RAM spike on signature reload | `ConcurrentDatabaseReload no` (scans pause briefly instead) |
| clamd port exposed | No published port, private bridge network only (§4.2) |
| Archive bombs | clamd's `MaxRecursion` / `MaxFiles` / `MaxScanSize` defaults stop the scan → still reported `OK` or a heuristic; the size cap bounds work |
| False positives | Release flow (25.7), audited; signature kept |
| Content decoded before scan (thumbnails via sharp) | Unchanged from today (sharp has its own pixel and size guards); a scan wouldn't harden image parsers anyway |

## 10. Deferred (add when …)
- **Scheduled rescans of `CLEAN` content:** when admins want new signatures applied to old files automatically. Add a weekly maintenance pass that queues the oldest `scannedAt`, rate-limited.
- **sha256 short-circuit:** mark a new upload `INFECTED` at once if any row with the same `sha256` is `INFECTED`. Add when the same malware is re-uploaded often.
- **Email alerts to SUPERADMINs:** when in-app `SECURITY` notifications aren't seen fast enough.
- **Dedicated scan worker / per-type queues:** see §9.

## Deliverables
`docker/clamav/clamd.conf`, compose services, env vars, schema (`ScanStatus`, scan fields, `VIRUS_SCAN`), `lib/clamav.ts`, `lib/scan.ts`, worker handler, producer wiring (upload, share upload, replace, restore, compression, promote, seed), gate in all content paths, `scan-status-badge` + detail/row/integrity/versions/share UI, `actions/scan.ts`, admin quarantine page, metrics, `scripts/backfill-scans.ts`, unit + integration tests, docs.
