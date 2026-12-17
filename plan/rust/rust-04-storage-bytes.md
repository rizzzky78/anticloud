# R4 — Object Storage & File Bytes

**Goal:** Every byte path moves to Rust: streaming uploads (own files, replace, share-link drop), downloads with `Range`, versions, public permanent links, avatars and job outputs. Memory stays bounded and object keys stay unchanged. The public URLs stay **exactly the same**, so the frontend's `<img>`, `<video>`, `<iframe>` and download links need no change.

**Depends on:** R3 **Unlocks:** R5, R9

## 1. Storage module (`core::storage`, full)

Port of `lib/storage.ts`, the **only** code that builds or parses object keys:

| TS | Rust | Notes |
|----|------|-------|
| `KeyPrefix` (`files`, `derived`, `archives`, `thumbs`, `avatars`), `buildObjectKey` | `KeyPrefix` enum, `build_object_key` | Identical key shapes (unit-tested against fixtures copied from existing rows) |
| `putObject`, `putObjectCompensated` | `put_stream(key, body, len, mime) -> PutOutcome { size, sha256 }` | ≤ 16 MiB: one `PutObject` with a sized body. Larger: multipart with 16 MiB parts and at most 4 parts in flight, `AbortMultipartUpload` on any error or client disconnect (a drop guard). SHA-256 is computed while streaming (`core::checksum::HashingReader`, port of `lib/checksum.ts`) |
| `getObjectStream`, `getPartialObjectStream` | `get_stream(key, range: Option<ByteRange>)` | Returns `ByteStream` → axum `Body`, never buffered |
| `statObject`, `removeObject(s)` | `stat`, `remove`, `remove_many` (DeleteObjects in batches of 1000) | |
| `presignedGetUrl` | `presign_get(key, ttl)` | Kept for parity, though app routes serve bytes themselves |
| `abortIncompleteUpload`, `abortMultipartUpload` | `abort_stale_multipart(older_than)` | Used by the maintenance sweep (R9) |
| `ensureBucket` | `ensure_bucket` (R0) | |

Bytes per request are bounded: at most (part size × in-flight parts) for uploads and the SDK chunk size for downloads.

## 2. Routes (same paths as today)

| Route | Rust handler | Key behaviour carried over |
|-------|--------------|----------------------------|
| `POST /api/files/upload` | `files::upload` | Raw body stream plus metadata headers (`x-display-name`, `x-folder-path`, `x-visibility`, `x-file-password`, `x-expires-at`, percent-decoded as in `decodeHeader`). `Content-Length` is required and checked; quota checked up front (`assertWithinQuota`); rate limit `upload:<userId>`; folder `assert_can_upload`; name conflict → `nextFreeName`; mime from header + `sniffMime` on the first 4 KiB (`lib/file-sniff.ts`); `initialScanStatus`; row insert after the object is stored, and the object is deleted if the insert fails; then queue thumbnail + scan, run Drive sync on dedicated folders, audit, bust usage/folder caches |
| `PUT /api/files/:id/replace` | `files::replace` | `REPLACE_RATE_LIMIT`, EDITOR+, not read-only; version snapshot + prune to `FILE_VERSION_LIMIT` (port of `lib/versions.ts#replaceFileContent`); new scan/thumbnail; notifies the owner |
| `POST /api/s/:token/upload` | `shares::request_upload` | Upload-request links: token resolve, `x-uploader-name`, per-link limits, token-route throttle |
| `GET /api/files/:id` | `files::content` | Masks 404/403 alike (no enumeration); `Range` → 206 (single range, suffix ranges; multi-range is ignored → 200, like `parseRangeHeader`); `assertServable` scan gate; file-password unlock cookie; `safeContentHeaders` (`lib/content-headers.ts`: sandbox CSP for user content, `inline` only for safe types, `nosniff`); one audit entry per view (not per seek request) |
| `GET /api/files/:id/versions/:versionId` | `versions::content` | Same gates as content |
| `GET /api/files/p/:token` | `files::permanent` | Public permanent token, scan gate, token-route throttle (R2) |
| `GET /api/jobs/:id/download` | `jobs::download` | Owner of the job only, `BULK_ARCHIVE` result key |
| `POST/DELETE /api/account/avatar` | `account::avatar` | Image sniff + 5 MiB cap, re-encoded by `image` (strips metadata), `avatars/` key, then bridge `refresh-sessions` (the session snapshot carries `image`) |
| `GET /api/avatars/:userId` | `account::avatar_get` | Public, cacheable (`Cache-Control: public, max-age=…, immutable` keyed by `avatarKey`) |
| `GET /api/files` | — | Not a byte route: it is the keyset-paginated JSON listing (`view=folder|starred|recent|trash|search`) behind the infinite lists. It is ported in **R5.1** at the same path and query contract |

Streaming routes get `DefaultBodyLimit::disable()` and **no** `TimeoutLayer`. An idle-read timeout (60 s without bytes) protects against slowloris.

## 3. Shared gates used by byte routes

- `core::scan::assert_servable(file, user)`: port of `lib/scan.ts#scanBlock/assertServable` (`CLAMAV_STRICT` semantics, D2/D3/D6 of phase 25), returning `423 SCAN_PENDING` / `423 INFECTED`.
- `core::file_password`: scrypt verify (format in README §5), `ac_file_<id>` HMAC cookie, `is_file_locked(file, level)` (ADMIN+ bypass).
- `core::quota`: `get_storage_usage`, `effective_quota`, `assert_within_quota`, `bust_storage_usage` (cache `usage:<userId>`; port of `lib/quota.ts`, raw SQL kept as `query!`).

## 4. Steps (agent actions)

### R4.1 — Storage module + checksum + sniff
- `core::storage` (§1), `core::checksum`, `core::sniff` (extension table + `infer`, port of `lib/file-sniff.ts`, `resolveUploadMime`).
- **Accept:** integration tests against MinIO: a 40 MiB random stream stores with matching SHA-256 and size; dropping the stream mid-way leaves **no** object and **no** open multipart upload (`ListMultipartUploads` empty); ranged GET returns exact bytes; the sniff unit cases from `tests/unit` port over and pass.

### R4.2 — Gates: scan, file password, quota
- §3 modules.
- **Accept:** unit tests for the scan state × strict matrix (phase 25 §2 D2–D6); a scrypt hash produced by Node's `hashSharePassword` (fixture) verifies in Rust and the other way round; the unlock-cookie HMAC matches a Node-generated fixture.

### R4.3 — Download routes
- `GET /api/files/:id`, versions, permanent token, job download, avatars GET.
- **Accept:** with a seeded file, Rust and TS answer the same request with an identical status, identical security headers and an identical body/range bytes (a scripted comparison kept for R13); a guest asking for a private file gets the same 404 as for a missing file.

### R4.4 — Upload routes
- Upload, replace, share-link upload, avatar POST/DELETE. Producers for thumbnail/scan jobs go through `core::jobs::enqueue` (R9.1 defines it; until R9 lands, the producer writes the same row + `RPUSH` contract, so the TS worker can still drain it).
- **Accept:** a 2 GiB upload completes with RSS staying under 150 MiB; quota overflow → 409 before any byte is stored; a wrong `Content-Length` → 400 with the object aborted; a replace keeps at most `FILE_VERSION_LIMIT` versions and deletes the pruned objects.

## 5. Risks & ceilings

- **Single-part threshold** (16 MiB) and part size are constants marked `ponytail:`. Raise them for very fast links; S3's 10 000-part cap gives a 160 GiB ceiling at 16 MiB parts.
- **Client disconnects** must abort multipart uploads. The drop guard covers this, and `abort_stale_multipart` in maintenance (R9) is the backstop, as `stale multipart sweep` is today.
