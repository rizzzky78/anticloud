# Phase 27: Image Tools (Background Remover, Bulk Compressor)

**Status:** built and tested in a browser; the check on the two live addresses is open (27.6).

**Goal:** two tools for signed-in users that run entirely in the browser. Images are never uploaded, and results exist only in the open tab until they are downloaded or the page is closed.

- `/tools/remove-background`: remove the background of one or many images.
- `/tools/compress`: compress, convert and resize many images with full control, then download one by one or as a ZIP.

**Depends on:** 26 (all shipped). **Database, Rust API, storage and env changes:** none.

---

## 1. Decisions to approve

| # | Decision | Recommendation | Why |
|---|----------|----------------|-----|
| D1 | Where the work runs | **In the browser**, in Web Workers | "Nothing is stored" holds by design: no request carries image bytes. The server gets no CPU or memory load. `AGENTS.md` says file bytes live in Rust, so this is a deliberate exception: these bytes never reach the server. |
| D2 | Background model | **BiRefNet-lite 512, fp16** (`studioludens/birefnet-lite-512`, MIT, 98.5 MB, any subject) | Exported at 512 px specifically to fit browser memory limits, and used by the open-source app BG0. Alternative: **ormbg int8** (Apache-2.0, 44.3 MB), a quicker first load, but its authors optimised it for photos of people. Either is downloaded once per browser, then cached. |
| D3 | Who can use it | Signed-in users | The existing session redirect in `proxy.ts` already covers `/tools/*`. |

## 2. What the codebase and environment impose

- **Plain-HTTP intranet origin:** browsers disable WebGPU and `SharedArrayBuffer` there. Both tools must work single-threaded. Over HTTPS the background remover uses WebGPU when the browser has it.
- **CSP (`proxy.ts`):** page scripts may not compile WASM. All WASM runs in workers loaded from `/_next/static`, which carry no page CSP, so **the CSP stays unchanged**. `connect-src 'self'` also means the model must be served by this app, not by a CDN.
- **Reused as is:** `readDroppedFiles` (files and folders), `nextFreeName`, `formatBytes`, `PageHeader`, `EmptyState`, the `components/ui/*` primitives.

### Checked: HTTP intranet and HTTPS tunnel

A probe page with this app's production script, worker and connect CSP rules, opened in Chromium over plain HTTP on a LAN address and on `localhost` (treated as secure, like HTTPS):

| Capability in a worker | HTTP (LAN) | Secure |
|------------------------|------------|--------|
| WASM (codecs, model on CPU) | yes | yes |
| `OffscreenCanvas`, image decode, PNG/JPEG/WebP encode | yes | yes |
| WebGPU | **no** | yes |
| Cache API, `crypto.randomUUID` | **no** | yes |
| WASM threads (`SharedArrayBuffer`) | no | no |

WASM on the page itself was blocked by the CSP on both, so it must stay in workers.

Rules that follow:
- Never depend on WebGPU, the Cache API, `crypto.randomUUID` or `navigator.clipboard`. IDs come from `newClientId`; paste uses the `paste` event; the model is cached by normal HTTP headers.
- The two addresses are separate origins, so a browser that uses both downloads the model once for each.
- On an address without WebGPU the page says that background removal runs on the CPU and is slower.

Not covered by the probe: the real tunnel, Firefox, Safari, the codecs and the model.

## 3. Libraries

| Need | Library | License | Note |
|------|---------|---------|------|
| Run the model | `onnxruntime-web` 1.31 | MIT | WebGPU with WASM fallback |
| JPEG, WebP, AVIF encoding | `@jsquash/jpeg` (MozJPEG), `@jsquash/webp`, `@jsquash/avif` | Apache-2.0 | The Squoosh codecs |
| PNG | `@jsquash/oxipng` + `upng-js` (palette reduction) | Apache-2.0, MIT | `upng-js` is old but small and stable |
| HEIC/HEIF input | `libheif-js` | LGPL-3.0 | Separate chunk, loaded only for HEIC files |
| TIFF input | `utif2` | MIT | Loaded only for TIFF files |
| ZIP | `client-zip` | MIT | Streams, supports ZIP64, no recompression |

JPEG, PNG, WebP, AVIF, GIF, BMP, ICO and SVG are decoded by the browser itself.

**Rejected**

- `@imgly/background-removal`: AGPL-3.0.
- BRIA RMBG 1.4: not under an open-source license.
- The 1024 px `BiRefNet_lite-ONNX` export: reported failing in browsers on both WebGPU (storage-buffer limit) and WASM (out of memory), [transformers.js issue 1972](https://github.com/huggingface/transformers.js/issues/1972). The 512 px export in D2 avoids both.
- Full BiRefNet 512 (473 MB): BG0's high-quality tier. Too large a download as the default; can be added later as an option.
- `libimagequant` (better PNG palettes, used by Pic Smaller): the upstream library is GPL or commercial.
- `@bg0/browser`: version 0.1, two releases, and it downloads the model from Hugging Face, which our CSP does not allow for page code.
- `@huggingface/transformers`: pulls in `sharp` and `onnxruntime-node` for about 40 lines of pre- and post-processing.
- `wasm-vips`: needs `SharedArrayBuffer`.
- `browser-image-compression`: no AVIF, no real PNG compression, last release 2023.

### Open-source projects reviewed

| Project | License | Taken from it |
|---------|---------|---------------|
| [opencoredev/bg0](https://github.com/opencoredev/bg0) | Apache-2.0 | Model choice; WebGPU to WASM fallback order; a second pass on the cropped subject for finer edges; stalled-download and hung-GPU timeouts |
| [joye61/pic-smaller](https://github.com/joye61/pic-smaller) | MIT | Animated WebP/AVIF detection; paste from clipboard; resize by longest side. It is also a Next.js app and serves codecs from `public/codecs`, which is our fallback if bundling fails |
| [civilblur/mazanoke](https://github.com/civilblur/mazanoke) | GPL-3.0 | Ideas only, no code. Its issues show what to test: SVG in Firefox, HEIC selection in the file picker, separate width and height limits, WebP colour bleeding |
| [GoogleChromeLabs/squoosh](https://github.com/GoogleChromeLabs/squoosh) | Apache-2.0 | The codecs, through jSquash |

Any code adapted from BG0 or Pic Smaller keeps its license notice.

## 4. Compressor behaviour

**Input:** JPEG, PNG, WebP, AVIF, GIF, BMP, ICO, SVG, HEIC/HEIF, TIFF. Detected from the file's bytes, not its extension. Files or whole folders, by drop, picker or clipboard paste.

**Settings** apply to the whole batch; format and quality can be overridden per image.

| Setting | Values |
|---------|--------|
| Output format | Keep original, JPEG, WebP, AVIF, PNG |
| Quality | 1–100, or lossless for WebP and AVIF |
| PNG | Lossless (default), or a palette of 2–256 colours with a warning that gradients may show bands |
| WebP | Sharp YUV, for cleaner edges on saturated colours |
| Target size | Optional maximum in KB; searches for the highest quality that fits |
| Resize | Maximum width, maximum height, longest side, or percent; never enlarges |
| Effort | Faster to smaller |
| Fill colour | Replaces transparency when the output is JPEG |
| File name suffix | Optional |
| Keep original if smaller | On by default; applies only when format and dimensions are unchanged |

**Rules**

- "Keep original" for formats with no encoder (HEIC, TIFF, BMP, ICO, SVG, GIF) gives JPEG, or PNG when the image has transparency.
- EXIF orientation is applied, then all metadata (including GPS) is removed and colours are converted to sRGB. The page says so. A kept original is untouched, so the page flags it as still carrying its metadata.
- Animated GIF, WebP, AVIF and PNG are skipped with a clear message, never silently flattened.
- An image over 100 megapixels is refused, the same cap as the backend.
- One bad file fails alone; the batch continues. Each item can be retried, cancelled or removed.
- Up to 3 workers (each holds a whole decoded image), 2 on phones and tablets. Only images being processed are decoded in memory. A crashed worker is replaced.
- Changing a setting marks finished results as outdated until they are run again.
- ZIP keeps folder structure and gives duplicate names a free one.
- Leaving the page with undownloaded results asks for confirmation.

## 5. Background remover behaviour

- Same drop zone and item list. Images run one at a time through one worker.
- First use shows model download progress; later visits read it from IndexedDB, because the Cache API is missing on plain HTTP and browsers may not keep a file this large in their HTTP cache.
- Changing the background, softness, crop or format reuses the mask already found.
- iPhones and iPads get a clear "not available" message, because the model needs more memory than they allow.
- The image is scaled to 512 × 512 for the model. A second pass on the cropped subject sharpens edges; if it fails, the first mask is kept. The mask is applied to the **full-resolution original**.
- Options: transparent or solid-colour background, edge softness, crop to subject, PNG or WebP output.
- Before/after comparison per image; download one or a ZIP.
- If WebGPU fails or does not answer within a time limit, the worker is recreated and the image is retried on WASM. A stalled model download stops with a retry button.

Not included: manual erase/restore brush, saving results to Anticloud, JPEG XL, camera RAW. Add when asked for.

## 6. Steps

### 27.1 Prove the model in a browser
- Download the D2 model to the scratchpad and run it from a static test page, without the dev server: WebGPU on a secure address, and single-threaded WASM on a plain-HTTP LAN address.
- Expected file: `onnx/model_fp16.onnx`, SHA-256 `eff9216bb2f9d3f023d9c2b7196845a7485739ab1f231593633e4d2344ffc516`.
- **Accept:** correct masks on a person, a product and an animal; time and peak memory recorded here. If WASM is unusable, stop and return to D2.
- **Result:** passed. Ryzen 7 6800H with integrated Radeon graphics, Chromium, clean masks on all three photos.

| | HTTP (LAN), WASM, one thread | Secure, WebGPU |
|---|---|---|
| Model start | 9.1 s | 7.0 s |
| Per image | 7.3–8.0 s | 6.9 s first, then 2.4–3.3 s |
| Browser process memory | about 2.2 GB | not measured |

  The edge-refining second pass doubles the per-image time, so it is on by default only with WebGPU.

### 27.2 Model delivery
- `scripts/fetch-models.ts`: download from a pinned Hugging Face revision, verify SHA-256, write to `public/models/` (git- and docker-ignored).
- `Dockerfile`: a separate cached stage runs the script; the runner copies the result. The web image grows by the model size.
- `next.config.ts`: long-lived immutable caching for `/models/*`, with the hash in the file name.
- **Accept:** a wrong hash fails the build; code-only changes do not download the model again.

### 27.3 Shared parts
- `lib/image-tools/formats.ts` (byte detection, animation check, naming), `lib/image-tools/decode.ts`, `lib/image-tools/save.ts`, `lib/image-tools/worker-pool.ts`, `hooks/use-image-batch.ts`.
- `components/image-tools/image-drop-zone.tsx`; export `fromFileList` from `upload-dialog.tsx`.
- Sidebar group "Tools" in `components/app-sidebar.tsx`, disabled for guests like the other entries.
- Unit tests for detection, animation check and naming.

### 27.4 Compressor
- `lib/image-tools/compress.worker.ts`, `lib/image-tools/encode.ts`, `components/image-tools/compress-client.tsx`, `components/image-tools/compress-settings.tsx`, `app/(app)/tools/compress/page.tsx`.
- Unit test for the target-size search.
- **Accept:** every input format in section 4 produces every output format; the network panel shows no request carrying image data.

### 27.5 Background remover
- `lib/image-tools/background.worker.ts`, `components/image-tools/background-client.tsx`, `app/(app)/tools/remove-background/page.tsx`.
- **Accept:** output dimensions equal the original (unless cropped).

### 27.6 Wrap up
- Index row in `plan/README.md`, section in `PROGRESS.md`, setup note in `SETUP.md` for `scripts/fetch-models.ts`.
- Both tools completed end to end on the deployed app, on the HTTP intranet address **and** through the Cloudflare tunnel, before the phase is ticked (user, or Claude when asked).
- One `next build`, because worker and WASM bundling under Turbopack is the main unknown that reading code cannot settle.
- **Result:** Turbopack compiled and bundled both workers and all codecs. The build then stopped at its type check because the Prisma client is not generated on this machine; the new files have no type errors. The built workers were driven through the real components in Chromium, on `localhost` and on a plain-HTTP LAN address:

| Check | Result |
|---|---|
| JPEG, PNG, WebP, AVIF, GIF, BMP, ICO, SVG, HEIC, TIFF into JPEG, PNG, WebP, AVIF | all 40 decode, with the right size, rotation and type |
| Lossless PNG, WebP, AVIF | identical to the source, pixel for pixel |
| 24-megapixel JPEG | two to JPEG (plus a small one) in 2.2 s; one to AVIF in 10.7 s |
| Background removal, secure, WebGPU, edges refined | four photos in 23 s including the model download |
| Background removal, plain HTTP, WASM | two photos in 25 s including the model download; one after a reload in 17 s without downloading again |
| Requests carrying image data | none |

  Not checked: Firefox, Safari, Android, and the deployed app.

## 7. Risks

| Risk | Handling |
|------|----------|
| Single-threaded WASM on the HTTP address | Measured in 27.1: about 7.5 s per image on a recent laptop; older machines will be slower |
| Turbopack may not bundle the codecs' optional multi-threaded files | Import the single-threaded codec files directly; if that fails, serve them from `public/codecs` |
| AVIF is slow on large photos | Effort setting, progress and cancel per image |
| Phones run out of memory | Megapixel cap, fewer workers, per-image failure. iPhones are the weak spot: BG0 needed a separate smaller model there. If 27.1 shows the same, iOS gets a clear "not supported on this device" message for background removal |
