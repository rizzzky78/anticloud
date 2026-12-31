<div align="center">

![App Logo](public/app-logo.png)

# Anticloud

**A self-hosted, secure file management platform.**

Own your files. Run it on your own hardware or your own cloud — no third-party
service required, no vendor lock-in.

[Architecture](#️-architecture) · [Features](#-features) · [Screenshots](#-screenshots) · [Tech stack](#-tech-stack) · [Quick start](#-quick-start) · [Configuration](#-configuration) · [Deployment](#-deployment)

</div>

---

## 📖 Overview

**Anticloud** is an open-source, self-hosted file management platform — a
Nextcloud-style system with a Next.js interface and a Rust backend. It pairs a
polished UI with a hardened server side: two-level role-based access control,
full-text search, background processing, an append-only audit trail, and
S3-compatible object storage.

Every backing service is **cloud-or-local, your choice** — run everything on one
box with Docker, or wire each piece to a managed provider (Neon, Upstash,
Cloudflare R2, …). The application code is identical either way.

> **Why "Anticloud"?** Because the cloud is just someone else's computer. This is
> yours.

---

## 🎯 Purpose & intent

Anticloud was built as a from-scratch demonstration of what it takes to ship a
"boring" cloud-storage product properly: real RBAC instead of a single owner
flag, a permission model that survives account deletion, background job
processing with a dead-letter queue instead of fire-and-forget async work, and
an audit trail that can't be edited after the fact. It's a portfolio project
first — there's no commercial backing or SLA — but the backend concerns
(permissions, storage decoupling, observability) are treated with production
seriousness rather than mocked out.

---

## 🏛️ Architecture

Anticloud is built around three separations of concern — **identity & access**,
**file lifecycle**, and **metadata intelligence** — with each backing service
owning exactly one kind of truth:

```mermaid
flowchart LR
  B[Browser] -->|"APP_PORT (3070)"| C["anticloud-gateway<br/>Caddy"]
  C -->|"pages, _next, /api/auth/*"| W["anticloud-production<br/>Next.js + Better-Auth"]
  C -->|"every other /api/*"| A["anticloud-api<br/>Rust, axum"]
  W -->|"RUST_API_URL"| A
  A -->|"/api/internal/auth/*"| W
  A --> P[(PostgreSQL)] & R[(Redis / Dragonfly)] & M[(MinIO / S3)]
  K["anticloud-worker-rs<br/>Rust, tokio"] --> P & R & M
  K --> CL[ClamAV] & G[Gotenberg]
  W -->|"Better-Auth, metrics"| P & R
```

- **Caddy** is the only container with a published port. It puts everything on one
  origin, answers 404 for the private `/api/internal/*` bridge, and overwrites
  `X-Client-IP` on every request ([`docker/caddy/Caddyfile`](docker/caddy/Caddyfile)).
- **Next.js** renders the pages and hosts **Better-Auth**. Pages and server actions
  hold no business logic: they call the Rust API through a client generated from its
  OpenAPI document ([`lib/README.md`](lib/README.md)).
- **The Rust API** ([`backend/`](backend)) owns all business logic, SQL, file bytes,
  share links, live notifications and metrics. It verifies Better-Auth sessions but
  never creates them.
- **The Rust worker** drains the job queue and runs the scheduled maintenance pass.
- **`anticloud-cli`** applies the schema migrations and runs one-off operations. The
  one-shot `anticloud-migrate` container runs `db migrate` on every `up`.

| Service                 | Responsibility                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **Better-Auth**         | The entry gate. Produces a verified identity that every downstream layer trusts without re-querying the database per request. |
| **PostgreSQL**          | All _relational_ truth — ownership, permissions, tags, notes, audit, metadata. Nothing binary ever touches it.                |
| **Object storage (S3)** | All _binary_ content. Objects are UUID-keyed; the user-visible name never appears in a storage key.                           |
| **Redis**               | Short-term memory — sessions, rate-limit counters, hot-data caches, tag-frequency sets, and the background job queue.         |

A few design rules fall out of this:

- **Renames, moves, and metadata edits never touch storage** — they're pure
  database operations. Only an actual binary replacement writes to the bucket.
- **Permission resolution is centralized and ordered**: superadmin bypass →
  explicit per-file grant → file visibility (public/private) → deny. Mention
  restrictions further _narrow_ access after RBAC. Handlers trust the resolved
  decision rather than re-checking inline.
- **The app fails fast** — every secret is validated at boot, so it never runs
  half-configured.

---

## ✨ Features

### Files & storage

- **Streamed upload, replace & download** — binaries flow client → Rust API →
  storage without ever hitting the app server's disk; no size cap by default.
- **Date-grouped browsing** — list views are bucketed server-side into _Today,
  Yesterday, This Week, This Month_, then by calendar month — computed in the
  query, not in memory.
- **Archive viewer** — open a ZIP, TAR or GZIP file in the browser, look through its
  folders and download only the files you need. Nothing is unpacked on the server.
  On a share link this needs downloads to be allowed and counts as one download.
- **Bulk download** — select many files and get a single ZIP. Each file's access
  is re-validated individually; excluded files are listed (with the reason) in a
  `manifest.txt` inside the archive. Large selections run as a background job and
  finish with an authenticated download served by the app.
- **Version history** — replacing a file never overwrites it: every previous
  version is kept (configurable limit) and can be downloaded or restored.
- **Folders as real objects** — create empty folders, rename, move or delete a
  whole folder tree, and upload entire folders from the browser.
- **Previews for every file type** — the worker renders small WebP previews for
  images, PDFs, Word/Excel/PowerPoint/ODF documents (via an isolated Gotenberg
  container), video frames, audio cover art or waveforms, text/code and SVG, so
  lists never download full-size originals. Files without a preview yet keep
  their usual type icon.
- **Checksums & duplicates** — SHA-256 computed while streaming each upload;
  identical files are flagged on upload, on the file page, and on the Storage page.
- **Storage quotas** — per-user limits (with a deployment default) counting files,
  recycle bin and version history; a Storage page shows where space goes.
- **On-demand compression** — compress a file server-side into a **derived
  version** linked to the original. Non-destructive by default; you choose which
  copy is canonical.
- **Soft delete & recycle bin** — deletions stay restorable for 30 days, then the
  worker's maintenance pass purges them; files can also be deleted permanently.
- **File expiry (TTL)** — set an expiry timestamp; the worker moves expired files
  to the recycle bin automatically.
- **Starred, Recent & sorting** — star favourites, jump back to recent work, and
  sort any folder by date, name or size.
- **Folders & display names** fully decoupled from physical storage keys.

### Access control & sharing

- **Share with people** — give a colleague **Viewer**, **Editor** (can upload new
  versions, edit notes and tags) or **Manager** access to a file, optionally until
  a date. Recipients are notified and find it under **Shared**.
- **Groups** — teams and departments managed by admins and group managers; share
  a file or folder with a whole group in one step.
- **Shared folders** — share a folder and everything in it (including files added
  later) with people or groups; the folder owner manages its contents.
- **Public share links** — links to a file or a whole folder (browsable, with
  ZIP download) with expiry presets, password, open and download limits,
  view-only mode, QR code, copy and native share, edit, regenerate and revoke.
  Tokens are stored hashed. Each link keeps a coarse access log (views,
  downloads, network and browser), and whoever created the link is
  notified when it is opened.
- **Share by email** — personal magic links to any address (no account needed),
  single-use or limited-use, optionally verified with a one-time emailed code.
- **File requests** — upload links into a folder for people without an account,
  with expiry, upload count, per-file size cap and allowed file types; the owner
  is notified of every upload.
- **Google Drive (optional)** — when the maintainer configures a Google OAuth
  client, users link their Google account in Settings and mirror their own files
  to their Drive (an `Anticloud` folder, `drive.file` scope only), shared
  privately or by public link. Renames, moves, new versions, trash, restore and
  deletes cascade to the Drive copy through a retried background job.
- **One permission resolver** — system roles (`SUPERADMIN`, `ADMIN`, `VIEWER`,
  `GUEST`), direct/group/folder grants, visibility and mention restrictions are
  resolved in one place and enforced identically by listings, search, downloads
  and ZIP exports.
- **Visibility modes** — `PUBLIC` / `PRIVATE`,
  **read-only** locks (mutations rejected until lifted), and
  **mention-restricted** public files (only mentioned users, people with their
  own access and superadmins may open them).
- **Unowned & orphaned files** — files can exist without an owner; when an owner
  account is deleted its files become _unowned_ (preserved per their visibility)
  rather than cascade-deleted.
- **Safe content serving** — uploads are served with `nosniff`, sandboxing CSP and
  forced download for active content, so an uploaded HTML/SVG file can never run
  script on the app origin.

### Collaboration

- **Tags** with Redis-backed frequency autocomplete.
- **@mentions** that notify users in-app — and open mention-restricted public
  files. A mention does not open a private file.
- **Real-time notifications** — shares, mentions, new versions, note edits and
  finished jobs arrive instantly over Server-Sent Events.
- **Versioned notes** — every edit is a new revision with authorship recorded;
  prior versions remain visible to the owner and admins.

### Search & discovery

- **Full-text search** powered by PostgreSQL `tsvector` + a GIN index, spanning
  file names, tags, and note content.
- **Permission-scoped results** — search never leaks names or metadata from files
  the requester can't see.
- **Advanced filters** — tag, date range, uploader, file type, and access level,
  composed into a single query.

### Operations & observability

- **Crash-safe job queue** with a dedicated worker for bulk archiving,
  compression, thumbnails and scheduled maintenance. Jobs are claimed atomically,
  recovered after a worker crash, retried with exponential backoff, and land in a
  **dead-letter queue** that superadmins can retry.
- **Append-only audit log** — who did what, to which file, when, and from which
  IP. No edit/delete path is exposed through the API.
- **Admin console** — create accounts, reset passwords, disable leavers, delete
  users while transferring their files, set storage quotas, review the audit log,
  inspect jobs, manage the system recycle bin, and review the antivirus
  quarantine.
- **Prometheus metrics** — `/api/metrics` exposes request, error, cache, job, and
  queue-depth counters in standard exposition format (bearer-token secured).

### Security

- **Better-Auth** username + password authentication with rate-limited sign-in /
  sign-up and Redis-backed sessions (DB never hit for session validation).
- **Two-factor authentication** (TOTP + backup codes), password change, active
  session list with remote sign-out, and an optional switch to disable public
  sign-up.
- **Strict environment contract** — every secret comes from the environment and is
  validated at boot; the app refuses to start half-configured.
- **No SQL injection surface** — the Rust backend uses sqlx queries with bound
  parameters, checked against the schema at compile time. Better-Auth goes through
  Prisma.
- **Antivirus scanning (optional)** — with a ClamAV container configured, every
  stored binary is scanned in the background after upload. Infected files are
  blocked for everyone across downloads, previews, ZIPs, share links,
  compression and Drive sync; owners, uploaders and superadmins are notified.
  Files awaiting a verdict are served only to their uploader in strict mode. A
  superadmin quarantine page rescans, releases false positives or deletes
  flagged files, all audited.

---

## 🧭 How it works

A new visitor lands on [Sign In](<app/(auth)/sign-in/README.md>) (or
[Sign Up](<app/(auth)/sign-up/README.md>) to register). Once authenticated,
`/` redirects straight into [Files](<app/(app)/files/README.md>), the
date-grouped file browser and home base of the app — upload, organize into
folders, and select files for bulk actions from here. Opening any file leads to
its [File Detail](<app/(app)/files/[id]/README.md>) page, where preview,
sharing, tags, mentions, and versioned notes all live. When the library grows,
[Search](<app/(app)/search/README.md>) finds files by name, tag, or type across
the whole account. [Notifications](<app/(app)/notifications/README.md>) surfaces
mentions and collaborator activity, and anything deleted passes through the
[Recycle Bin](<app/(app)/trash/README.md>) before it's gone for good.
[Settings](<app/(app)/settings/README.md>) covers profile, theme, and signing
out. Admins and superadmins get
[Users & Roles](<app/(app)/admin/users/README.md>). Superadmins also get
[Audit Logs](<app/(app)/admin/audit/README.md>),
[Background Jobs](<app/(app)/admin/jobs/README.md>), and a system-wide
[Recycle Bin](<app/(app)/admin/recycle-bin/README.md>) — visible only to them.

## 🗺️ Pages

| Page                 | Route                  | Description                                                | Doc                                                            |
| -------------------- | ----------------------- | ------------------------------------------------------------ | --------------------------------------------------------------- |
| Sign In               | `/sign-in`              | Authenticate with email/username + password                  | [README](<app/(auth)/sign-in/README.md>)                        |
| Sign Up               | `/sign-up`              | Register a new account                                       | [README](<app/(auth)/sign-up/README.md>)                        |
| Files                 | `/files`                | File browser, folders, upload (files or folders), bulk actions | [README](<app/(app)/files/README.md>)                           |
| Recent                | `/recent`               | Files you worked on in the last 30 days                       | —                                                               |
| Starred               | `/starred`              | Your favourite files                                          | —                                                               |
| Shared                | `/shared`               | Shared with me / shared by me (files and folders)             | —                                                               |
| Groups                | `/groups`               | Teams and their members                                       | —                                                               |
| Storage               | `/storage`              | Usage vs quota, breakdown, largest files, duplicates          | —                                                               |
| File Detail           | `/files/[id]`           | Preview, sharing, versions, tags, mentions, notes, checksum   | [README](<app/(app)/files/[id]/README.md>)                      |
| Shared link           | `/s/[token]`            | Public file, folder or upload-request page (no account)       | —                                                               |
| Two-factor check      | `/two-factor`           | Second sign-in step for accounts with 2FA                     | —                                                               |
| Search                | `/search`               | Full-text search by name, tag, or file type                  | [README](<app/(app)/search/README.md>)                          |
| Notifications         | `/notifications`        | Mentions and collaborator activity feed                      | [README](<app/(app)/notifications/README.md>)                   |
| Recycle Bin           | `/trash`                | Restore your own soft-deleted files within 30 days            | [README](<app/(app)/trash/README.md>)                           |
| Settings & Account    | `/settings`             | Profile & avatar, theme, password, 2FA, sessions, sign out      | [README](<app/(app)/settings/README.md>)                        |
| Users & Accounts (admin) | `/admin/users`       | Create/disable/delete users, roles, passwords, quotas          | [README](<app/(app)/admin/users/README.md>)                     |
| Audit Logs (admin)    | `/admin/audit`          | Append-only security audit trail (superadmin-only)             | [README](<app/(app)/admin/audit/README.md>)                     |
| Background Jobs (admin) | `/admin/jobs`         | Queue health, job status, dead-letter queue (superadmin-only)  | [README](<app/(app)/admin/jobs/README.md>)                      |
| Recycle Bin (admin)   | `/admin/recycle-bin`    | System-wide soft-deleted file recovery (superadmin-only)        | [README](<app/(app)/admin/recycle-bin/README.md>)               |

---

## 📸 Screenshots

### Files & uploads

Date-grouped file browser with streamed uploads.

![File browser](public/app-screenshot/anticloud-page-files-v2.png)

|                                                               |                                                                                |
| :-----------------------------------------------------------: | :----------------------------------------------------------------------------: |
| ![Files list](public/app-screenshot/anticloud-page-files.png) | ![Upload dialog](public/app-screenshot/anticloud-page-files-upload-dialog.png) |
|                        **Files list**                         |                               **Upload dialog**                                |

### File detail & collaboration

Preview, versioned notes, tags, mentions, and tokenized sharing.

![File detail](public/app-screenshot/anticloud-page-file-detail.png)

|                                                                                 |                                                                                         |
| :-----------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------: |
| ![Versioned notes](public/app-screenshot/anticloud-page-files-detail-notes.png) | ![Sharing & permissions](public/app-screenshot/anticloud-page-files-detail-sharing.png) |
|                               **Versioned notes**                               |                                **Sharing & permissions**                                |

### Search

Permission-scoped full-text search across names, tags, and notes.

![Search](public/app-screenshot/anticloud-page-search.png)

### Authentication

![Sign in](public/app-screenshot/anticloud-login-page.png)

### Admin console

|                                                                                    |                                                                            |
| :--------------------------------------------------------------------------------: | :------------------------------------------------------------------------: |
|   ![User management](public/app-screenshot/anticloud-page-users-management.png)    |  ![Audit log](public/app-screenshot/anticloud-page-admin-audit-logs.png)   |
|                             **User & role management**                             |                         **Append-only audit log**                          |
| ![Background jobs](public/app-screenshot/anticloud-page-admin-background-jobs.png) | ![Recycle bin](public/app-screenshot/anticloud-page-admin-recycle-bin.png) |
|                      **Background jobs & dead-letter queue**                       |                    **Recycle bin (soft-deleted files)**                    |

---

## 🧱 Tech stack

| Layer          | Choice                                                                          |
| -------------- | ------------------------------------------------------------------------------- |
| Gateway        | [Caddy 2](https://caddyserver.com)                                              |
| Web            | [Next.js 16](https://nextjs.org) (App Router) + [React 19](https://react.dev), TypeScript, on [Bun](https://bun.sh) |
| Backend        | Rust (edition 2024): [axum](https://github.com/tokio-rs/axum) API, [tokio](https://tokio.rs) worker, clap CLI |
| Styling        | [Tailwind CSS v4](https://tailwindcss.com) + [shadcn/ui](https://ui.shadcn.com) |
| Auth           | [Better-Auth](https://better-auth.com) in Next.js, with [Prisma 7](https://www.prisma.io) as its adapter |
| Database       | PostgreSQL via [sqlx](https://github.com/launchbadge/sqlx), which also owns the migrations |
| Cache / queue  | Redis or Dragonfly via [redis-rs](https://github.com/redis-rs/redis-rs) (backend) and [ioredis](https://github.com/redis/ioredis) (web) |
| Object storage | S3-compatible via the AWS SDK for Rust (MinIO, R2, AWS S3, …)                   |
| API contract   | OpenAPI via [utoipa](https://github.com/juhaku/utoipa) → typed client via [openapi-fetch](https://openapi-ts.dev) |
| Motion / UI    | GSAP, Recharts, dnd-kit, media-chrome                                           |

Each backing service can be **local or cloud**:

| Service        | Local              | Cloud                                  |
| -------------- | ------------------ | -------------------------------------- |
| PostgreSQL     | Postgres container | Neon, Supabase, RDS, …                 |
| Redis          | Redis container    | Upstash, … (`rediss://`)               |
| Object storage | MinIO container    | Cloudflare R2, AWS S3, Backblaze B2, … |

---

## 🚀 Quick start

This runs the whole system on one machine with **Docker Desktop** (Windows or
macOS). For a Linux server, follow [`SETUP.md`](SETUP.md) instead.

You need Docker with Compose V2 and [Bun](https://bun.sh) 1.2 or later. Bun is used
only to create the first admin; nothing Rust-related is installed on the host. The
first build compiles the Rust workspace and is slow. See
[SETUP.md §2](SETUP.md#2-prerequisites) for the disk space it needs.

```bash
# 1. Environment: fill it in as described in SETUP.md §3
cp .env.example .env

# 2. Local PostgreSQL, Redis and MinIO
docker compose -f docker-compose.local.yml up -d --wait postgres redis minio

# 3. Gateway, web, API and worker (migrations run first, automatically)
docker compose -f docker-compose.yml -f docker-compose.desktop.yml --env-file .env up -d --build

# 4. The first admin account
bun install
bunx prisma generate
bun run create:superadmin
```

Open **http://localhost:3070** and sign in.

---

## ⚙️ Configuration

All configuration is environment variables, documented in
[`.env.example`](.env.example). One `.env` feeds every container, and each process
validates it at boot: Next.js in [`lib/env.ts`](lib/env.ts), the Rust services in
[`backend/crates/core/src/config.rs`](backend/crates/core/src/config.rs). A missing
or malformed value fails fast with a readable error.

| Variable                                | Required | Description                                                              |
| --------------------------------------- | :------: | ------------------------------------------------------------------------ |
| `NODE_ENV`                              |    –     | `development` \| `test` \| `production`                                  |
| `DATABASE_URL`                          |    ✅    | PostgreSQL connection string. Cloud DBs usually need `?sslmode=require`. |
| `REDIS_URL`                             |    ✅    | Redis connection string. Use `rediss://` for TLS (e.g. Upstash).         |
| `MINIO_ENDPOINT`                        |    ✅    | Storage host (e.g. `localhost`, or `<id>.r2.cloudflarestorage.com`).     |
| `MINIO_PORT`                            |    ✅    | Storage port (`9000` for MinIO, `443` for cloud).                        |
| `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` |    ✅    | Storage credentials.                                                     |
| `MINIO_BUCKET`                          |    ✅    | Bucket name (auto-created on boot if missing).                           |
| `MINIO_USE_SSL`                         |    ✅    | `true` for HTTPS storage, `false` for local HTTP.                        |
| `MINIO_REGION`                          |    –     | Cloud only — e.g. `auto` (R2) or `us-east-1` (AWS).                      |
| `MINIO_PATH_STYLE`                      |    –     | Override addressing style; leave unset to auto-detect.                   |
| `BETTER_AUTH_SECRET`                    |    ✅    | 32+ char random secret for signing sessions.                             |
| `BETTER_AUTH_URL`                       |    ✅    | Public base URL Better-Auth runs under (no trailing slash).              |
| `APP_URL`                               |    ✅    | Public base URL of the app.                                              |
| `APP_PORT`                              |    –     | Host port the gateway publishes (default `3070`).                        |
| `INTERNAL_API_SECRET`                   |    ✅    | 32+ char secret shared by Next.js and the Rust API for their private calls. |
| `CRON_SECRET`                           |    ✅    | 16+ char bearer token guarding `/api/cron/expire` (manual maintenance).  |
| `FILE_VERSION_LIMIT`                    |    –     | Previous versions kept per file (default `20`, `0` disables history).    |
| `DEFAULT_STORAGE_QUOTA_MB`              |    –     | Default per-user quota in MiB (default `0` = unlimited).                 |
| `ALLOW_SIGNUP`                          |    –     | `false` lets only admins create accounts (default `true`).               |
| `TRUSTED_ORIGINS`                       |    –     | Other origins the app answers on (e.g. LAN IP + Cloudflare tunnel).      |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | –    | Enable the Google Drive integration (set both; see SETUP §5).           |
| `EMAIL_FROM` + `RESEND_API_KEY` or `SMTP_URL` | –  | Enable share-by-email and emailed one-time codes (Resend or any SMTP).  |
| `CLAMAV_HOST`                           |    –     | clamd host (e.g. `clamav`); set to enable antivirus scanning (SETUP).    |
| `CLAMAV_PORT`                           |    –     | clamd TCP port (default `3310`).                                         |
| `CLAMAV_TIMEOUT_MS`                     |    –     | Idle socket timeout while a file streams to clamd, in ms (default `60000`). |
| `CLAMAV_SCAN_TIMEOUT_MS`                |    –     | Max wait for clamd's verdict after the last byte, in ms (default `600000`). |
| `CLAMAV_SCAN_CONCURRENCY`               |    –     | Scans the worker runs at once; keep ≤ clamd `MaxThreads` (default `3`). |
| `CLAMAV_MAX_SCAN_MB`                    |    –     | Larger content is not scanned, marked "Not scanned" (default `512`).     |
| `CLAMAV_STRICT`                         |    –     | `true` serves unscanned content only to its uploader (default `true`).   |
| `GOTENBERG_URL`                         |    –     | Gotenberg URL (e.g. `http://gotenberg:3000`); enables office previews.   |
| `RUST_API_URL`                          |    –     | Where Next.js reaches the API (default `http://anticloud-api:8080`).     |
| `WEB_INTERNAL_URL`                      |    –     | Where the API reaches Next.js (default `http://anticloud-production:3000`). |
| `API_BIND`                              |    –     | Address the API listens on (default `0.0.0.0:8080`).                     |
| `DATABASE_MAX_CONNECTIONS`              |    –     | Postgres pool per Rust process (default `20` API, `10` worker; SETUP §8). |
| `WORKER_DEFAULT_CONCURRENCY`            |    –     | Jobs the worker runs at once, scans excluded (default `1`).              |
| `SHUTDOWN_GRACE_SECONDS`                |    –     | Seconds in-flight requests and jobs get to finish (default `30`).        |
| `RUST_LOG` / `LOG_FORMAT`               |    –     | Rust log filter, and `json` or `pretty` output.                          |
| `SUPERADMIN_*`                          |    –     | Optional non-interactive bootstrap for the first admin.                  |

### Switching a service between local and cloud

You only change the connection value — no code changes:

```bash
# Local Postgres → Neon
DATABASE_URL=postgresql://user:pass@ep-xyz.neon.tech/anticloud?sslmode=require

# Local Redis → Upstash (note the rediss:// TLS scheme)
REDIS_URL=rediss://default:pass@apex-12345.upstash.io:6379

# Local MinIO → Cloudflare R2
MINIO_ENDPOINT=<account_id>.r2.cloudflarestorage.com
MINIO_PORT=443
MINIO_USE_SSL=true
MINIO_REGION=auto
```

---

## 🐳 Deployment

[`docker-compose.yml`](docker-compose.yml) runs the gateway, web server, Rust API,
Rust worker, ClamAV and Gotenberg. PostgreSQL, Redis (or Dragonfly) and MinIO are
**not** part of it: point the variables above at services you already run, on the
same host or at a managed provider.

```bash
cp .env.example .env                            # then fill in the secrets
docker compose --env-file .env up -d --build    # first install: starts everything
bash deploy.sh                                  # updates: pull, build, migrate, swap behind health gates
```

No Compose profile is needed.

**The full guide lives in [`SETUP.md`](SETUP.md)**, including how to upgrade a
database that an older, Prisma-managed version created.

---

## 📂 Project structure

```
app/                 Next.js App Router: pages, plus two groups of API routes
  (auth)/            sign-in / sign-up / two-factor
  (app)/             authenticated app: files, search, settings, admin
  api/auth/          Better-Auth
  api/internal/auth/ private bridge the Rust API uses for passwords and sessions
actions/             server actions: thin wrappers that call the Rust API
components/          UI components (shadcn/ui based)
lib/                 web-side modules: API client, auth, env, UI helpers
backend/             Rust workspace
  crates/core/       domain logic, SQL, storage, queue, config
  crates/api/        HTTP API (axum)
  crates/worker/     job consumer and scheduled maintenance
  crates/cli/        anticloud-cli: migrations, backfills, cache flush, OpenAPI
  migrations/        sqlx migrations, the source of truth for the schema
docker/              Caddy and clamd configuration
prisma/              generated mirror of the schema, for Better-Auth's adapter
proxy.ts             page redirects, CSP nonce, guard of the internal bridge
scripts/             create-superadmin, seed, cutover-smoke, test-runner
tests/               unit, component, integration, e2e and parity suites
```

How the backend moved from TypeScript to Rust, and the engineering rules it
follows, is recorded in [`RUST_MIGRATION.md`](RUST_MIGRATION.md).

---

## 🔒 Security

- Secrets are **environment-only** and validated at boot — never hardcoded.
- Authentication is handled by **Better-Auth**; sessions live in Redis.
- Backend SQL is **sqlx** with bound parameters, and Better-Auth goes through
  **Prisma**. User input is never spliced into a query string.
- Only the gateway publishes a port. The API, worker, clamd and Gotenberg stay on
  the private Docker network.
- The audit log is **append-only** with no exposed mutation path.

Found a vulnerability? Please open a private security advisory rather than a
public issue.

---

## 🤝 Contributing

Issues and pull requests are welcome. Please keep changes focused, follow the
existing conventions (kebab-case files, PascalCase components, server actions in
`actions/`, business logic in `backend/`), and avoid introducing new runtime
dependencies without discussion.

---

## 📄 License

No license file is included yet. Until a `LICENSE` is added, all rights are
reserved by the maintainers — add one (e.g. MIT, Apache-2.0) to make the intended
open-source terms explicit.

---

## 💼 Portfolio summary

Anticloud is a self-hosted, Nextcloud-style file management platform with a
Next.js 16 front end and a Rust (axum, tokio, sqlx) backend on PostgreSQL, Redis,
and S3-compatible storage — every backing
service swappable between a local Docker container and a managed cloud
provider with no code changes. It implements two-level RBAC with per-file
grants and visibility modes, tokenized share links, tagging and @mentions,
versioned notes, full-text search, a Redis-backed background job queue with
dead-letter handling, and an append-only audit log, all behind a Better-Auth
session layer. The standout engineering is in the details normally skipped in
demo projects: permission resolution ordering, orphaned-file handling on
account deletion, non-destructive on-demand compression, and Prometheus
metrics for queue and cache health.
