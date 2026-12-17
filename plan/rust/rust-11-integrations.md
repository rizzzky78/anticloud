# R11 — Integrations: ClamAV Scanning, Google Drive

**Goal:** The two external integrations move to Rust with identical behaviour: background virus scanning over clamd `INSTREAM` (scan lane), and the optional Google Drive mirror. Drive uses the OAuth tokens Better-Auth stored encrypted.

**Depends on:** R10, R7 **Unlocks:** R12

## 1. ClamAV (`core::clamav`, `worker::scan`)

- **Client** (port of `lib/clamav.ts`, about 150 lines, no crate): `tokio::net::TcpStream` → `zINSTREAM\0`, frames of `u32 BE length + bytes` (64 KiB chunks), terminator `0u32`, reply `stream: OK` / `stream: <sig> FOUND` / `INSTREAM size limit exceeded` → `TooLarge`. Idle timeout `CLAMAV_TIMEOUT_MS` while sending; verdict wait `CLAMAV_SCAN_TIMEOUT_MS`; `ping()` (`zPING\0` → `PONG`) and `version()` for metrics.
- **Job** (port of `lib/scan-job.ts#scanObject`): verdict keyed by **`objectKey`** across `file` and `file_version` (phase 25 rule); size > `CLAMAV_MAX_SCAN_MB` → `SKIPPED`; last-attempt failure → `FAILED`; `INFECTED` → SECURITY notification + audit; `CLEAN`/`SKIPPED` → queue `THUMBNAIL` (the deferred preview); scan phase key `job:scan:phase:<objectKey>` for the live status badge (`setScanPhase`/`getScanPhase` ported).
- **Producers** (`core::scan::queue_scan`, `initial_scan_status`) are already called from R4/R5/R10 call sites.
- `anticloud-cli backfill scans [--all]` replaces `scripts/backfill-scans.ts`.

## 2. Google Drive (`core::drive`, `worker::drive`)

| TS (`lib/google-drive.ts`, `actions/google-drive.ts`) | Rust |
|---|---|
| `getDriveConnection` | read the `account` row (`providerId='google'`), **decrypt** `accessToken`/`refreshToken` (README §5: XChaCha20-Poly1305, key = SHA-256(secret), hex(nonce‖ct); `$ba$<v>$` envelope accepted), refresh via `https://oauth2.googleapis.com/token` when expired, **re-encrypt in the same format** and update `accessToken`/`accessTokenExpiresAt` |
| `runDriveJob` (`DriveJobPayload` variants) | `worker::drive::run` against Drive v3 REST with `reqwest` (`files.create` multipart/resumable upload streamed from S3, `files.update`, `files.delete`, `permissions.create` for `DriveSharing`) |
| `queueDriveSync`, `queueDriveSyncFiles`, `queueDriveSyncSubtree`, `queueDriveDelete` | `core::drive::queue_*` (same payloads) |
| `revokeGoogleGrant` | `POST https://oauth2.googleapis.com/revoke` |
| `actions/google-drive.ts` (8 actions) | `GET /api/v1/drive/status`, `POST /api/v1/drive/retry-failed`, `POST /api/v1/drive/disconnect`, `GET /api/v1/files/:id/drive`, `POST /api/v1/files/:id/drive/link`, `PUT /api/v1/files/:id/drive/sharing`, `POST /api/v1/files/:id/drive/retry`, `DELETE /api/v1/files/:id/drive/link` |

- **Linking stays in Better-Auth** (`authClient.linkSocial`, scope `drive.file`, offline access). Rust only consumes the stored tokens.
- Scan guard: infected or unscanned content is never pushed (phase 25 D3 enforcement).
- Disabled cleanly when `google_drive_enabled` is false (endpoints → `404`, jobs → completed no-op with reason).

## 3. Steps (agent actions)

### R11.1 — clamd client
- **Accept:** a unit test against a fake clamd (`TcpListener`) reconstructs the exact bytes plus the terminator and covers OK, FOUND, size limit, silent server → timeout, refused → error (the phase 25.3 test, ported).

### R11.2 — Scan job + phase status + backfill
- **Accept:** EICAR uploaded through Rust → `INFECTED`, download returns `423 INFECTED` for everyone including SUPERADMIN, quarantine lists it; a replace during the scan records the verdict on the row that holds that `objectKey` now.

### R11.3 — OAuth token compatibility
- `core::crypto::better_auth::{encrypt, decrypt}`.
- **Accept:** a token encrypted by Better-Auth (fixture from `symmetricEncrypt`) decrypts in Rust; a Rust-encrypted token decrypts with Better-Auth's `symmetricDecrypt` (one-off Bun script in `tests/helpers`, run by the user); an enveloped `$ba$1$…` value decrypts.

### R11.4 — Drive jobs & endpoints
- **Accept:** against a Google test project (credentials only in the user's `.env`), linking a file uploads it, sharing changes set permissions, deleting the file removes the Drive copy; with the integration disabled every endpoint returns `404`.

## 4. Risks & ceilings

- **Better-Auth token format changes** on upgrade are caught by R11.3's fixture test. Re-capture the fixture on every Better-Auth bump, together with R2.1's.
- **Drive API quotas** are unchanged (same call pattern). Backoff on `429`/`5xx` goes through the job retry, as in TS.
