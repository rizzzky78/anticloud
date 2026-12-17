# `lib/` — service clients & primitives

Foundation layer every later phase imports. Each module has a **single
responsibility** and a single owner of its concern. Keep these rules intact.

## Modules

| Module | Responsibility | Rule |
|---|---|---|
| [`env.ts`](env.ts) | Parse + validate `process.env` with Zod at load; export typed `env`. | **Only** reader of `process.env`. Fails fast on missing/invalid vars. |
| [`db.ts`](db.ts) | Singleton `PrismaClient` via the Postgres driver adapter. | Hot-reload safe. Lazy — no connection on import. |
| [`redis.ts`](redis.ts) | Singleton ioredis client + key-namespace convention (`NS`, `redisKey`). | All keys use a declared namespace prefix. Lazy connect. |
| [`cache.ts`](cache.ts) | JSON helpers over Redis: `getJSON`, `setJSON`, `del`, `delByPrefix`. | Phases use these instead of hand-rolling serialization. |
| [`storage.ts`](storage.ts) | Singleton MinIO client + object helpers + `buildObjectKey`. | **Only** module that talks to MinIO or builds/parses object keys. |
| [`result.ts`](result.ts) | `AppError` (code/message/status) + `toApiError()`. | Handlers serialize only `{ code, message }`; never leak stacks. |
| [`utils.ts`](utils.ts) | `cn()` Tailwind class merge (shadcn/ui). | UI utility only. |
| [`scan.ts`](scan.ts) | Antivirus contract shared by web and worker: `initialScanStatus()` for new content, `queueScan(objectKey)`, and the serving gate `scanBlock()` / `assertServable()`. | Every content path (download, preview, ZIP, share, compression, Drive push) calls the gate **after** its access check, so a 423 never reveals a file to someone without access. `INFECTED` is blocked for everyone. |
| [`clamav.ts`](clamav.ts) | clamd client over TCP (`node:net`): `scanStream()` streams bytes with `INSTREAM` (clean / infected + signature / too large), `pingClamd()`, `clamdVersion()`. | **Only** module that talks to clamd. Worker-side; streams, never buffers a whole object. |
| [`scan-job.ts`](scan-job.ts) | `VIRUS_SCAN` job handler: finds the row holding an `objectKey`, scans it, writes the verdict, notifies and audits on `INFECTED`, then queues the follow-ups a clean verdict unlocks (thumbnail, Drive sync). | Verdicts are written by `objectKey` (`updateMany`), so they land on whichever `File` or `FileVersion` holds that content now. The last failed attempt writes `FAILED`. |
| [`thumbnail-renderers.ts`](thumbnail-renderers.ts) | `rendererFor(mimeType, displayName)` and one renderer per preview kind (svg, pdf via Poppler, office via Gotenberg, video/audio via FFmpeg, text/code), each returning a PNG for `thumbnails.ts` to turn into WebP. | Tools run with `execFile` and an args array (never a shell), hard timeouts and size caps. `null` means "nothing to picture" (final); a missing binary returns `null` with one warning per kind. |

## Conventions

- **Config**: read it via `import { env } from "@/lib/env"`. Nothing else touches `process.env`.
- **Binary**: read/write via `lib/storage.ts`. PostgreSQL holds relational truth; MinIO holds bytes. Metadata ops never touch MinIO.
- **Caching**: keys go through `redisKey(NS.x, ...)`; values through `cache.ts`.
- **Errors**: throw `AppError`; convert at the boundary with `toApiError()`.

## Directory skeleton

```
lib/      service clients & primitives (this dir)
actions/  server actions ("use server") — added in later phases
app/api/  Next.js Route Handlers — added in later phases
```

File names are `kebab-case`; exported components are `PascalCase` (see `CLAUDE.md`).
