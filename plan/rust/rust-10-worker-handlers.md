# R10 — Worker Handlers: Compression, Bulk Archives, Previews, Checksums

**Goal:** The default-lane job handlers move to Rust with output parity: gzip derivatives, bulk ZIP archives, thumbnails/previews for every supported kind, and the checksum/thumbnail backfills as CLI commands.

**Depends on:** R9, R5 **Unlocks:** R11

## 1. Handlers

| JobType | TS | Rust | Parity notes |
|---------|----|------|--------------|
| `COMPRESSION` | `lib/compression.ts#compressFile` | `worker::compression` | `is_already_compressed` mime table copied verbatim; `async-compression` gzip streamed object → `put_stream` (`derived/` key); derived file row + scan + thumbnail queueing as TS; result `{ derivedFileId }` |
| `BULK_ARCHIVE` | `worker.ts#buildBulkArchive` | `worker::archive` | `filter_accessible` (R3.4) re-checked at run time; scan gate per file; `ZipNamer` de-duplicates names; stored entries (level 0); `manifest.txt` with the same `[INCLUDED]/[EXCLUDED] <reason>` lines; streamed through a `tokio::io::duplex` into `put_stream` (`archives/` key); a partial object is removed on failure; notify `JOB`; result `{ success, archiveKey, downloadUrl: "/api/jobs/<id>/download" }` |
| `THUMBNAIL` | `lib/thumbnails.ts#generateThumbnail` + `lib/thumbnail-renderers.ts` | `worker::previews` | See §2 |
| `TTL_EXPIRY` | `runMaintenance` | `core::maintenance::run` (R9.3) | report merged into the result as TS does |

## 2. Preview pipeline

Same control flow as `generateThumbnail`: skip deleted, skip `INFECTED` and awaiting-verdict content (the scan job re-queues later), drop a stale thumbnail when the type no longer previews, mark failed on a `None` render or on the last attempt's error, and **attach only if `objectKey` is unchanged** (`UPDATE … WHERE id=$1 AND "objectKey"=$2`, otherwise delete the new thumbnail).

| Kind | TS renderer | Rust renderer |
|------|-------------|---------------|
| image | `sharp` decode + `rotate()` (EXIF) | `image` 0.25 decode with `Limits` (max 100 M pixels, matching `limitInputPixels`), `apply_orientation`, first frame only for animated formats; formats `image` can't decode (e.g. AVIF/HEIC without native decoders) fall back to `ffmpeg -frames:v 1` |
| svg | `svgIsSelfContained` gate + `sharp` rasterise | same self-contained gate (ported regexes), `resvg` + `usvg` with **no** resource resolver (no external fetches) and system fonts via `fontdb` |
| pdf | `pdftoppm` page 1 | `pdftoppm -f 1 -l 1 -png -r 96` via `tokio::process::Command` |
| office | Gotenberg (LibreOffice) → PDF → `pdftoppm` | `reqwest` multipart to `GOTENBERG_URL/forms/libreoffice/convert` with `nativePageRanges=1`, 90 s timeout, then pdf renderer; skipped when `office_previews_enabled` is false |
| video | `ffmpeg` frame | same `ffmpeg` args as TS |
| audio | `ffmpeg` cover art / waveform | same `ffmpeg` args as TS |
| text / markdown | `textPageSvg` → sharp | `text_page_svg` ported (same layout constants) → `resvg`; `is_binary_text` guard ported |

- **Encoding:** resize with `fast_image_resize` (Lanczos3, `fit: inside`, `withoutEnlargement`, `THUMB_SIZE` copied), then **lossy WebP q72** via the `webp` crate (bundled libwebp; `image`'s own WebP encoder is lossless-only).
- **External processes:** `Command` with an args vector (never a shell), `kill_on_drop(true)`, the same `EXEC_TIMEOUT_MS`, stdout capped at `EXEC_MAX_BUFFER`, stderr truncated to 500 chars in the error, a missing binary → `None` with one warning per kind per process.
- **Source limits:** `RENDER_MAX_BYTES` per kind enforced while streaming (byte-limit reader); temp files in a private `tempfile::TempDir`, removed on drop.
- CPU-bound decode/resize/encode runs in `spawn_blocking`.

## 3. CLI backfills (`anticloud-cli`)

| TS script | CLI command |
|-----------|-------------|
| `scripts/backfill-thumbnails.ts` | `anticloud-cli backfill thumbnails [--all] [--batch N]` |
| `scripts/backfill-checksums.ts` | `anticloud-cli backfill checksums [--batch N]` (streams each object through SHA-256, updates `sha256`; resumable by `sha256 IS NULL`) |
| `scripts/backfill-scans.ts` | `anticloud-cli backfill scans [--all]` (R11) |
| `scripts/setup-fts.ts` | folded into `0001_baseline` (R1) |
| `scripts/create-superadmin.ts`, `scripts/seed.ts` | **stay TypeScript**: they create password-bearing users through Better-Auth (D1) |

## 4. Steps (agent actions)

### R10.1 — Compression
- **Accept:** a 50 MiB text file compresses to a derivative whose `gunzip` output equals the source byte for byte; an already-compressed mime is refused with the TS message; the result shape equals TS.

### R10.2 — Bulk archive
- **Accept:** an archive of 3 files where 1 is inaccessible and 1 is `INFECTED` contains 1 entry plus a manifest with the matching EXCLUDED reasons; killing the worker mid-archive leaves no `archives/` object after recovery and retry; the archive opens in `unzip -t`.

### R10.3 — Preview renderers
- §2, one module per kind behind a `match`. No trait objects: the kinds are a closed enum.
- **Accept:** a fixture corpus (one file per kind plus EXIF-rotated JPEG, animated GIF, malicious SVG with an external `href`, binary file mislabelled as text) produces WebP thumbnails within ±1 px of TS dimensions; the malicious SVG and the binary text produce no thumbnail; a missing `ffmpeg` disables only audio/video previews.

### R10.4 — Thumbnail job + backfills
- `THUMBNAIL` handler with the objectKey-guarded attach; `backfill thumbnails` and `backfill checksums`.
- **Accept:** replacing a file while its thumbnail renders discards the stale thumbnail (the guard); backfills are idempotent and resumable.

## 5. Risks & ceilings

- **Visual drift vs `sharp`/libvips** (resampling, colour profile handling) is accepted within the ±1 px dimension check. Pixel-exact parity is not a goal.
- **AVIF/HEIC decoding** relies on ffmpeg in the worker image. If a format ever needs native decoding, add `libheif`/`dav1d` to the worker image rather than to the code.
