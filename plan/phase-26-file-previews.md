# Phase 26 — Previews for All File Types

**Goal:** Every file that can be pictured gets a preview icon (a WebP thumbnail) rendered by the worker: PDFs, Office/ODF documents, spreadsheets, slides, video, audio, text/code, SVG, plus the raster images that already have one. **A file whose preview isn't rendered yet, failed, or isn't supported looks exactly like it does today** (type icon, or the browser's own image/video rendering), so nothing regresses while previews catch up.

**Depends on:** Phase 18 (thumbnails), 12 (job queue). **Integrates with:** Phase 25 (render only after a clean scan, when 25 is done). **Unlocks:** —

---

## 1. Approach

This phase extends Phase 18. It doesn't build a second system. The existing pieces stay as they are: `File.thumbnailKey`, `JobType.THUMBNAIL`, the `thumbs/` prefix, `generateThumbnail`'s "attach only if `objectKey` unchanged" swap, orphan sweep in `lib/maintenance.ts`, and serving via `GET /api/files/[id]?preview=1`. What changes is that `supportsThumbnail` / `generateThumbnail` become a small **renderer table**: each file kind produces a PNG/JPEG buffer, and the existing sharp step turns that into a 320 px WebP.

```mermaid
flowchart LR
  J[THUMBNAIL job] --> R{rendererFor<br/>mime + extension}
  R -- image --> S[sharp]
  R -- svg --> SV[sharp / librsvg<br/>external refs rejected]
  R -- pdf --> P[pdftoppm page 1]
  R -- office --> G[Gotenberg<br/>LibreOffice → PDF p.1] --> P
  R -- video --> F[ffmpeg frame<br/>via presigned URL]
  R -- audio --> FA[ffmpeg cover art<br/>else waveform]
  R -- text/code --> T[first 40 lines → SVG → sharp]
  S & SV & P & F & FA & T --> W[sharp → 320px WebP → thumbs/ → attach]
```

## 2. Libraries & tools

| Kind | Tool | License / footprint | Why this one |
|------|------|---------------------|--------------|
| Raster images, SVG, text, final WebP | **sharp** (already installed; libvips + librsvg) | Apache-2.0, 0 MB new | Already used by Phase 18 |
| PDF page 1 | **Poppler `pdftoppm`** (`apk add poppler-utils`) | GPL binary, run as a separate process (no linking); ~5 MB | Fast, battle-tested, one command |
| Word/Excel/PowerPoint/ODF/RTF/CSV | **Gotenberg 8** (`gotenberg/gotenberg:8-libreoffice`): LibreOffice behind an HTTP API | MIT; separate container, ~1 GB image, ~0.5–1 GB RAM | Popular open-source wrapper. Keeps LibreOffice (the riskiest parser) **out of the worker**, and handles process pooling, restarts and timeouts. Converts **only page 1** (`nativePageRanges=1-1`) |
| Video frame, audio cover/waveform | **FFmpeg** (`apk add ffmpeg`) | LGPL/GPL binary as a separate process; ~80 MB | The standard tool. Reads remote input with HTTP Range, so a 2 GiB video is never downloaded in full |
| Fonts for text/SVG | `font-dejavu` + `fontconfig` (apk) | Free; ~5 MB | Alpine ships no fonts, and librsvg needs some |

Rejected: LibreOffice inside the worker image (+600 MB, no isolation), `pdfjs-dist` + `node-canvas` (native build pain on Alpine), `mupdf.js` (AGPL), `unoserver` (Gotenberg already wraps it more completely), browser-side rendering (needs the full original per row, the problem Phase 18 solved).

## 3. Renderer table

`rendererFor(mimeType, displayName)` decides the kind. It reuses `lib/preview-kind.ts` (`image | video | audio | pdf | text | markdown | docx | sheet | slides`) and adds legacy office extensions that have no in-browser viewer (`doc dot odt ott rtf wpd ppt pps odp xls ods`; `.csv/.tsv` go to office so they look like a sheet).

| Kind | Max source | How (all `execFile` with an args array, never a shell) | Output |
|------|-----------|-----------------------------------------------------|--------|
| image | 80 MB (unchanged) | existing sharp path | — |
| svg | 5 MB | Reject when any `href`/`xlink:href` isn't `#…` or `data:` (no external or `file://` loads); sharp `density: 96` | PNG |
| pdf | 200 MB | Object → temp file → `pdftoppm -f 1 -l 1 -singlefile -scale-to 640 -png in.pdf out` | PNG |
| office | 100 MB | Object → temp file named `input.<validated ext>` (never the user's name) → `POST {GOTENBERG_URL}/forms/libreoffice/convert` (multipart `files`, `nativePageRanges=1-1`) → PDF → pdf renderer | PNG |
| video | none (range reads) | `ffmpeg -hide_banner -loglevel error -protocol_whitelist http,https,tcp,tls -format_whitelist mov,mp4,m4a,3gp,matroska,webm,avi,mpegts,flv,ogg,asf -ss 1 -i <presigned URL, 5 min TTL> -frames:v 1 -vf thumbnail=30,scale=640:-2 -f image2pipe -c:v png pipe:1`; empty output (clip < 1 s) → retry once with `-ss 0` | PNG |
| audio | none (range reads) | Cover art: `-i URL -map 0:v:0 -frames:v 1 -f image2pipe -c:v png pipe:1`; none → waveform: `-t 600 -i URL -filter_complex aformat=channel_layouts=mono,showwavespic=s=640x200:colors=#8a8f98 -frames:v 1 …`. Same protocol whitelist; the format whitelist adds pure audio containers `mp3,wav,flac,aac,aiff,caf,wv,ape` (playlist/concat formats stay excluded) | PNG |
| text / markdown / code | reads first 64 KiB only | `getPartialObjectStream(key, 0, 65536)` → UTF-8 decode; > 2 % NUL/U+FFFD → binary → no preview. First 40 lines × 80 cols, tabs → 2 spaces, **XML-escaped**, into a 640×800 "page" SVG (`DejaVu Sans Mono` 14 px, theme-neutral paper/ink colors) → sharp. HTML/Markdown appear as **source text** and are never rendered | PNG |
| anything else (archives, executables, fonts, …) | — | not queued → keeps today's type icon | — |

Shared rules:
- Temp files go in `mkdtemp(os.tmpdir())` and are removed in `finally`. The stream copy stops past the kind's max (the `readAll`-style guard from Phase 18).
- `execFile` options: `timeout: 60_000`, `killSignal: "SIGKILL"`, `maxBuffer: 20 MB`. Gotenberg request: `AbortSignal.timeout(120_000)`.
- A renderer returns `null` for "nothing to picture" (binary text, audio without cover where the waveform failed, an SVG with external refs). That is a final outcome, not an error.
- A missing binary (`ENOENT`, e.g. a Windows dev box without ffmpeg) → `null` + one warning per kind per process. Install the tool, then `backfill:thumbnails --retry-failed`.
- Gotenberg `4xx` (corrupt/unsupported document) → `null`. `5xx`, `503` or connection refused → throw, so the job retries.

## 4. Configuration

| Var | Default | Notes |
|-----|---------|-------|
| `GOTENBERG_URL` | unset (empty = unset) | e.g. `http://gotenberg:3000`. Unset = office kinds not supported (`supportsThumbnail` returns false, nothing queued) |

Nothing else. Tool paths are the `PATH` defaults; size caps and timeouts are constants in code (`ponytail:` comment, promote to env when someone needs to tune them).

Gotenberg service flags (compose `command`):
```
gotenberg --api-timeout=90s --api-disable-download-from \
          --libreoffice-restart-after=10 --libreoffice-auto-start \
          --log-level=warn
```
- `--api-disable-download-from` closes Gotenberg's URL-fetching feature (an SSRF vector).
- The `-libreoffice` image variant has no Chromium, so there are no HTML/URL routes at all.
- **No published port.** It's reachable only on `anticloud-net`, like clamd in Phase 25. Gotenberg's API has no authentication.

## 5. Steps (agent actions)

### 26.1 — Infrastructure
- `docker-compose.yml`: service `gotenberg` (`gotenberg/gotenberg:8-libreoffice`, pinned minor tag, `restart: unless-stopped`, `command` per §4, `mem_limit: 1g`, network `anticloud-net`, **no `ports`**, healthcheck `curl -f http://127.0.0.1:3000/health`). The worker gets `depends_on: gotenberg: condition: service_started`.
- `docker-compose.local.yml`: same service on `127.0.0.1:13000:3000` (existing port-offset convention).
- `Dockerfile` worker stage: `RUN apk add --no-cache openssl ca-certificates poppler-utils ffmpeg font-dejavu fontconfig`. The web `runner` stage stays unchanged (it never renders).
- `lib/env.ts`: `GOTENBERG_URL` (optional URL, empty = unset) + `export const officePreviewsEnabled = !!env.GOTENBERG_URL`. `.env.example` (empty), `.env.docker.example` (`http://gotenberg:3000`).
- **Accept:** `docker compose exec anticloud-worker pdftoppm -v` and `ffmpeg -version` both print versions; Gotenberg `/health` answers on the local port; the app boots with `GOTENBERG_URL` unset.

### 26.2 — Schema
- `File.thumbnailFailedAt DateTime?`: set when the current content produced no preview (renderer returned `null`, or the last attempt failed). Without it, backfill would re-queue the same unrenderable files on every run.
- User runs `bunx prisma migrate dev` / `generate`.
- **Accept:** one nullable column added.

### 26.3 — Renderer pipeline
- `lib/thumbnail-renderers.ts`: `rendererFor(mimeType, displayName)` and the per-kind renderers per §3, plus a 15-line `run(bin, args, { input? })` helper over `execFile` (stdout as a Buffer, `ENOENT` → `null`).
- `lib/thumbnails.ts`:
  - `supportsThumbnail(mimeType, size, displayName)`: `rendererFor(...)` ≠ null, the size is within the kind's max, and `office` requires `officePreviewsEnabled`.
  - `queueThumbnail(file)` gets `displayName` in its argument.
  - `generateThumbnail(fileId, { lastAttempt })`: picks the renderer, then runs the **existing** sharp step (`rotate()` is only for images; `resize(320, 320, { fit: "inside" })`, WebP q72) and the existing attach/swap logic unchanged. On `null`, or on an error when `lastAttempt` is true, it sets `thumbnailFailedAt` via `updateMany where { id, objectKey }` (same race guard) and drops any stale thumbnail.
  - SVG leaves the "excluded" list, because it goes through the guarded svg renderer.
- `worker.ts` `THUMBNAIL` case passes `lastAttempt: job.attempts + 1 >= job.maxAttempts`.
- One runnable check: `tests/unit/lib/thumbnail-renderers.test.ts`. It covers a `rendererFor` table (mime/extension → kind, incl. `.doc`, `.csv`, a `.ts` TypeScript file uploaded as `video/mp2t` → text, unknown → null), text-page XML escaping (`<script>&` appears literally in the SVG text), the binary-text heuristic, and SVG external-ref rejection.
- **Accept:** uploading a PDF, a DOCX, an XLSX, a PPTX, an MP4, an MP3 with cover art, a `.ts` source file and an SVG each produces a WebP thumbnail within seconds (DOCX/PPTX ≤ ~10 s). A ZIP gets no job and keeps its icon.

### 26.4 — Producers & lifecycle
- Pass `displayName` at every `queueThumbnail` call: `app/api/files/upload/route.ts`, `app/api/s/[token]/upload/route.ts`, `lib/versions.ts` (`afterContentChange`), `scripts/seed.ts`, `scripts/backfill-thumbnails.ts`.
- Wherever content changes and `thumbnailKey: null` is already written (`replaceFileContent`, `restoreFileVersion`, promote-derivative in `actions/compress.ts`), also write `thumbnailFailedAt: null`. Promote-derivative then queues a thumbnail for the original (today it only clears it).
- **Phase 25 present:** queue `THUMBNAIL` from the scan verdict (`CLEAN` or `SKIPPED`) instead of from the producers, so LibreOffice, Poppler and FFmpeg never parse content ClamAV flagged. Never render `INFECTED`. **Phase 25 absent:** producers queue as today.
- **Accept:** replacing a PDF with a DOCX swaps the preview to the DOCX page; the old thumbnail object is removed.

### 26.5 — Serving & UI (fallback = today's behavior)
- `app/api/files/[id]/route.ts`, `?preview=1`: serve `thumbnailKey` for **any** type (drop the `mimeType.startsWith("image/")` condition on the thumbnail branch only). The no-thumbnail path stays **byte-for-byte unchanged**: images ≤ 3 MB fall back to the original, video posters keep using Range on the original, and large images still get 404.
- `lib/file-list.ts` (raw SQL select + Prisma select) and `components/file-list-types.ts`: add `hasThumbnail` (`"thumbnailKey" IS NOT NULL`) and `version` if it isn't already exposed. Same for any other list that renders `FileRow` (search, starred, recent, shared).
- `components/file-thumbnail.tsx`: new props `hasThumbnail`, `version`.
  - `hasThumbnail` → `<img src="/api/files/{id}?preview=1&v={version}">` for **every** type (the `v` param busts the 300 s browser cache when content changes). Documents/text use `object-cover object-top` (the top of page 1 reads best). Video keeps the play overlay; audio gets a small `Music` corner badge (lucide). `onError` → fall through to the branch below.
  - otherwise → **the current code path unchanged** (image/video from the original, else `FileTypeIcon` / mime icon). This is the "not rendered yet = looks like today" guarantee.
- `components/file-row.tsx`: pass the two new props.
- No live push when a preview finishes: the row upgrades from icon to preview on the next list load or refresh. `// ponytail: no realtime thumbnail event; publish one on attach if users notice.`
- Don't edit `components/ui/*`; use existing tokens only.
- **Accept:** a folder with mixed types shows page/frame previews for rendered files and the exact current icons for the rest. With the worker stopped, the page looks identical to before this phase.

### 26.6 — Backfill & docs
- `scripts/backfill-thumbnails.ts`: select live files with `thumbnailKey = null AND thumbnailFailedAt = null` that pass `supportsThumbnail`, in batches of 500. `--retry-failed` also includes `thumbnailFailedAt != null` (after installing a tool or enabling Gotenberg).
- SETUP.md: Gotenberg service, worker apk tools, `GOTENBERG_URL`, the "no published ports" note, backfill flags, and that Windows dev boxes without ffmpeg/poppler simply get no previews for those kinds. README: features + config row. `lib/README.md`: `thumbnail-renderers.ts`.
- **Accept:** on an existing install, `bun run backfill:thumbnails` gives existing PDFs, documents and videos previews, and a second run queues nothing new.

## 6. Test plan

| Level | What | Where |
|-------|------|-------|
| Unit | `rendererFor` table, text escaping, binary heuristic, SVG ref guard | `tests/unit/lib/thumbnail-renderers.test.ts` |
| Integration | `?preview=1` serves the WebP for a non-image with `thumbnailKey`, and keeps today's responses when there's none | `tests/integration/files/` (reuse `tests/helpers/routes.ts`) |
| Integration | Content change clears `thumbnailFailedAt`; `null` render sets it; swap guard discards a stale render | `generateThumbnail` with a stubbed renderer |
| Component | `FileThumbnail` with `hasThumbnail` → `<img>` for a PDF; without → the same output as today (snapshot of the current branch) | `tests/components/file-thumbnail.test.tsx` |
| Manual | Real tools: a sample of each kind via local compose (Gotenberg + worker in Docker) | — |

Renderer binaries aren't added to `docker-compose.test.yml`. Tests stub the renderer boundary; only the manual pass uses the real tools.

## 7. Risks & ceilings

| Risk | Mitigation / ceiling |
|------|----------------------|
| Parser exploits in LibreOffice / Poppler / FFmpeg on untrusted files | LibreOffice isolated in Gotenberg (own container, no ports, `download-from` disabled); worker runs as non-root; hard timeouts + SIGKILL; size caps; after Phase 25, only clean content is rendered; keep images patched (`deploy.sh` rebuild) |
| FFmpeg playlist/concat SSRF (a `.m3u8` uploaded as `video/*`) | `-format_whitelist` excludes `hls`/`concat`; `-protocol_whitelist` limits protocols; input is a 5-minute presigned URL to our own bucket |
| SVG loading local/remote resources | Renderer rejects any non-fragment/non-data `href` before librsvg sees it |
| Single serial worker: an office render (2–10 s) or a big backfill delays other jobs | `// ponytail: shared job loop; dedicated preview worker / per-type queue when backfill or scan latency hurts.` Run backfill off-hours. Same ceiling as Phase 25 §9 |
| Gotenberg memory creep | `--libreoffice-restart-after=10`, `mem_limit: 1g`, `restart: unless-stopped` |
| Worker image grows ~90 MB | Accepted; the web image is untouched |
| Fonts missing in documents | Gotenberg ships common fonts; exotic fonts render substituted. A thumbnail is an icon, not a faithful render |

## 8. Deferred (add when …)
- **EPUB cover, PSD/AI, CAD, 3D models, font specimens:** when users store those types in volume.
- **Realtime "preview ready" push:** when users notice rows upgrading only on refresh.
- **2× (640 px) thumbnails for retina grids:** when grid previews look soft on HiDPI screens.
- **Animated video hover previews:** when there's a product ask.

## Deliverables
Gotenberg compose service (prod + local), worker image tools, `GOTENBERG_URL`, `File.thumbnailFailedAt`, `lib/thumbnail-renderers.ts`, generalized `lib/thumbnails.ts` + worker case, producer/lifecycle updates, `?preview=1` for all types, `FileThumbnail` `hasThumbnail` path with unchanged fallback, list selects, backfill flags, unit/integration/component tests, docs.
