# anticloud — Setup and Deployment

How to run **anticloud** on a Linux server (Ubuntu Server) over plain HTTP on the
intranet, how to run the same stack on a workstation, and how to work on the Rust
backend.

Target deployment: **http://10.54.204.59:3070**

Commands are written for bash. On Windows, use Git Bash.

---

## 1. Architecture

```
                          host:3070 (HTTP)
                                │
                     ┌──────────▼──────────┐
                     │  anticloud-gateway  │  Caddy, the only published port
                     └────┬───────────┬────┘
     pages, /api/auth/*   │           │   every other /api/*
          ┌───────────────▼──────┐ ┌──▼──────────────┐
          │ anticloud-production │◄►  anticloud-api   │   anticloud-worker-rs
          │ Next.js :3000        │ │  Rust :8080     │   Rust, no port
          └───────────────┬──────┘ └──┬──────────────┘          │
                          │           │ host.docker.internal    │
        ┌─────────────────┴───┬───────┴──────────────────┬──────┘
    Postgres :5432       Dragonfly :6379            MinIO :9000
 (existing containers already running on this host)
```

[`docker-compose.yml`](docker-compose.yml) creates these containers. None of them
needs a Compose profile: plain `up` starts them all.

| Container              | Role                                                                    | Ports             |
| ---------------------- | ----------------------------------------------------------------------- | ----------------- |
| `anticloud-gateway`    | Caddy. Routes requests, sets the trusted client address                 | `3070` → `3070`   |
| `anticloud-production` | Next.js 16 web server: pages and Better-Auth                            | none              |
| `anticloud-api`        | Rust HTTP API: all business logic, uploads, downloads, live updates     | none              |
| `anticloud-worker-rs`  | Rust worker: background jobs and scheduled maintenance                  | none              |
| `anticloud-migrate`    | Runs `anticloud-cli db migrate` once per `up`, then exits               | none              |
| `anticloud-clamav`     | ClamAV antivirus daemon (clamd + freshclam), used by the worker         | none              |
| `anticloud-gotenberg`  | Gotenberg 8 (LibreOffice) for office previews, used by the worker       | none              |

The API and the worker start only after `anticloud-migrate` has exited successfully.

Everything except the gateway lives only on the private `anticloud-net` network.
**Never publish the other ports**: neither clamd (TCP 3310) nor Gotenberg (HTTP 3000)
has any authentication, and the API trusts the `X-Client-IP` header it receives,
which only the gateway makes trustworthy.

PostgreSQL, DragonflyDB, and MinIO are **not** managed here — they are expected
to already be running on the host with their default ports published.

---

## 2. Prerequisites

- Docker Engine + Compose V2 plugin (`docker compose version`).
- Postgres, DragonflyDB, and MinIO running on the host with ports published
  (`5432`, `6379`, `9000`). For a workstation, `docker-compose.local.yml` provides
  them (§4.2).
- A database, and MinIO credentials allowed to create the bucket. `anticloud-api`
  creates a missing bucket at boot.
- [Bun](https://bun.sh) 1.2 or later, on any machine that can reach Postgres and
  Redis. Only the scripts in `scripts/` need it, such as creating the first admin.

You do **not** need a Rust toolchain. The images and the development commands in §9
compile inside Docker.

> **Important — host networking:** the containers reach the backing services
> through `host.docker.internal`, which resolves to the docker bridge gateway.
> The backing services must therefore listen on the host gateway interface
> (bind to `0.0.0.0`, not only `127.0.0.1`). If Postgres/Dragonfly/MinIO only
> listen on `127.0.0.1`, the containers will not be able to connect.

### Disk space

Building the Rust images takes far more disk than running them. Keep about **20 GB**
free on Docker's disk before the first build. That is an estimate with headroom; the
sizes below were measured in December 2026.

| What                                                      | Size                      |
| --------------------------------------------------------- | ------------------------- |
| Development toolbox image, `anticloud-rust-toolbox:1.100` | 3.4 GB                    |
| Downloaded crates, volume `anticloud-rust-dev_cargo-registry` | 0.5 GB                |
| Debug build output, volume `anticloud-rust-dev_cargo-target`  | 2.5 GB or more per `CARGO_SLOT` |
| Virus signatures, volume `clamav-db`                      | about 0.4 GB              |

- The toolbox and the two `anticloud-rust-dev` volumes exist only where the backend is
  developed (§9). A server that only deploys does not have them.
- A release build also fills Docker's build cache with the compiled dependencies. The
  next build reuses it, so `docker builder prune` frees space but makes the next build
  slow again.
- `deploy.sh` keeps the five newest images per service. Lower that with `--keep`.
- Check usage with `docker system df`. On a machine shared with other projects, remove
  images and volumes by name and avoid `docker system prune`, which affects every
  project.

---

## 3. Configure environment

```bash
cp .env.example .env
```

The same `.env` feeds every container. The full contract and inline notes live in
[`.env.example`](.env.example). Each process validates its configuration at boot and
exits with a list of the invalid variables.

### 3.1 Server

Set real values for at least:

- `BETTER_AUTH_SECRET` — at least 32 chars: `openssl rand -base64 48`
- `INTERNAL_API_SECRET` — at least 32 chars: `openssl rand -hex 32`. Next.js and the
  Rust API use it to recognise each other.
- `CRON_SECRET` — `openssl rand -hex 32`
- `DATABASE_URL` — Postgres user/password/db
- `REDIS_URL`
- `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` / `MINIO_BUCKET`
- `APP_URL` and `BETTER_AUTH_URL` — the primary URL the browser uses,
  including scheme + port (`http://192.168.8.9:3070`).
- `TRUSTED_ORIGINS` — any other address the app is reached on, comma-separated
  (e.g. a Cloudflare tunnel `https://cloud.oilmovement70.com`). Requests on
  hosts not listed fall back to `BETTER_AUTH_URL`. Keep the tunnel's default
  Host header (no `httpHostHeader` override) so server actions pass Next's
  origin check.
- `APP_PORT` — host port the gateway publishes (default `3070`).

Leave `RUST_API_URL`, `WEB_INTERNAL_URL` and `API_BIND` at their defaults: they name
the containers above.

### 3.2 Workstation (Docker Desktop)

Start from `.env.example` and change these. The addresses are the ones
`docker-compose.local.yml` publishes; `docker-compose.desktop.yml` rewrites them for
the containers. The two `LOCAL_PG_*` credentials are required, are not in
`.env.example`, and must match `DATABASE_URL`.

```bash
APP_URL=http://localhost:3070
BETTER_AUTH_URL=http://localhost:3070
TRUSTED_ORIGINS=

LOCAL_PG_USER=anticloud
LOCAL_PG_PASSWORD=<choose one>
LOCAL_PG_DB=anticloud
DATABASE_URL=postgresql://anticloud:<same password>@127.0.0.1:15432/anticloud
REDIS_URL=redis://127.0.0.1:16379/0

MINIO_ENDPOINT=127.0.0.1
MINIO_PORT=19000
MINIO_ACCESS_KEY=<choose one>
MINIO_SECRET_KEY=<choose one, 8 characters or more>
```

Set the three secrets of §3.1 as well.

---

## 4. Build and start

### 4.1 Server

If the database was created by an older version of anticloud that used Prisma
migrations, do §7 first.

```bash
docker compose --env-file .env up -d --build
```

This builds the web and Rust images, applies the schema migrations and starts
everything. The first build compiles every Rust dependency and is slow; later builds
reuse the cache. The web image also downloads the background-removal model (98.5 MB)
from Hugging Face once, so the first build needs internet access.

Check status and logs:

```bash
docker compose ps -a
docker compose logs anticloud-migrate
docker compose logs -f anticloud-api
docker compose logs -f anticloud-worker-rs
```

`anticloud-migrate` should show `Exited (0)`, and `anticloud-production` and
`anticloud-api` should report `healthy`.

### 4.2 Workstation (Docker Desktop)

```bash
docker compose -f docker-compose.local.yml up -d --wait postgres redis minio
docker compose -f docker-compose.yml -f docker-compose.desktop.yml --env-file .env up -d --build
```

The first command starts only the data services, because the second one brings its own
ClamAV and Gotenberg. Then create the first admin (§5) and open
**http://localhost:3070**.

After changing web code, rebuild that service alone:

```bash
docker compose -f docker-compose.yml -f docker-compose.desktop.yml --env-file .env up -d --build anticloud-production
```

- **`bun run dev` alone is not enough.** It serves the pages, but the browser also
  calls `/api/*`, and only the gateway routes those paths to the Rust API.
- Run `bun run fetch:models` once before `bun run dev`, or *Tools → Remove background*
  reports that it is not installed. Docker builds do this themselves.
- This setup relies on Docker Desktop. On plain Linux, `docker-compose.local.yml`
  publishes its ports on `127.0.0.1` only, which containers cannot reach. Use services
  bound to the host gateway instead, as in §2.

For demo data, run `bun run seed` **instead of** creating an admin in §5 (after its
first two commands). It creates its own accounts and refuses to touch a database that
already has users. `bun run seed --reset` **wipes** the database, the bucket and the
Redis database first.

---

## 5. First superadmin and optional features

Accounts are created through Better-Auth, so this step is a Bun script and not part of
`anticloud-cli`. Run it from a checkout of this repository after the migrations have
applied.

On a workstation:

```bash
bun install
bunx prisma generate
bun run create:superadmin
```

On the server, `.env` points at `host.docker.internal`, which the host itself does not
resolve. Override the two addresses for this one command. `--no-save` keeps the
checkout clean for `deploy.sh`.

```bash
bun install --no-save
bunx prisma generate
DATABASE_URL='postgresql://USER:PASSWORD@127.0.0.1:5432/anticloud' \
REDIS_URL='redis://127.0.0.1:6379' \
bun run create:superadmin
```

The script prompts for the details. Add `--promote` to turn an existing account into a
superadmin, or set the `SUPERADMIN_*` variables and pass `--yes` to run it without
prompts.

### Antivirus scanning (ClamAV)

Every stored binary (uploads, file-request uploads, new versions, compressed
copies) is scanned in the background by the worker after it lands in MinIO.
Uploads stay fast, and a ClamAV outage never breaks an upload. Content flagged
as infected cannot be downloaded, previewed, zipped, shared, compressed or
pushed to Google Drive, by anyone, the owner and superadmins included.

Scanning is on when `CLAMAV_HOST` is set: use `CLAMAV_HOST=clamav`, the service name
in `docker-compose.yml`. Leave it empty to run without a scanner.

- **Resources:** compose limits the `anticloud-clamav` container to **3 GB** of RAM
  (`mem_limit: 3g`), most of it for the signature database. The database (~400 MB) is
  kept in the `clamav-db` volume so restarts don't re-download it.
- **First boot:** freshclam downloads the signature database (1–5 minutes)
  before clamd starts listening, and the container reports `healthy` only after
  that. Scan jobs retry with backoff for about 30 minutes, so uploads made
  meanwhile are scanned once clamd is up. Scans have their own queue, so
  thumbnails and other jobs are not held back.
- **Ports:** never publish 3310 (see the note in §1). The worker reaches clamd
  over `anticloud-net` only.
- **Strict mode** (`CLAMAV_STRICT=true`, the default): a file that is still
  being scanned, or whose scan failed, is served only to the person who
  uploaded it until it is clean. `false` blocks only infected files.
- **Size cap:** content larger than `CLAMAV_MAX_SCAN_MB` (default 512, max
  2048) is not scanned and shows a "Not scanned" badge. Keep it at or below the
  limits in [`docker/clamav/clamd.conf`](docker/clamav/clamd.conf).
- **Concurrency:** `CLAMAV_SCAN_CONCURRENCY` (default 3) must stay at or below
  `MaxThreads` in the same file.

Recommended rollout on an existing install:

1. Start the container with `CLAMAV_HOST` still empty and wait until
   `docker compose ps` shows `anticloud-clamav` as `healthy`.
2. Set `CLAMAV_HOST=clamav` and run `docker compose --env-file .env up -d`, which
   recreates the services whose environment changed. `docker compose restart` does not
   re-read `.env`. New content is now scanned.
3. Queue a scan for everything stored before scanning existed. Run it
   off-hours: these scans share the scan queue with new uploads.

   ```bash
   docker compose run --rm anticloud-migrate backfill scans
   ```

   `--failed` also retries scans that failed, and `--all` rescans clean and
   skipped files too (to apply newer signatures). The command exits with a
   message when `CLAMAV_HOST` is unset.
4. Review **Admin → Quarantine** (superadmin only). It lists infected files
   and failed scans: rescan one, **Rescan failed** after a clamd outage,
   release a false positive (the signature stays on record), or delete the file
   permanently. An infected file stays blocked during a rescan, until the new
   result is in. Every action is written to the audit log, and owners, uploaders
   and superadmins get a security notification when a file is flagged.

To roll back, empty `CLAMAV_HOST` and run `up -d` again: pending and failed files
become downloadable again, while infected files stay blocked.

### Previews for documents, video and audio

The worker renders a small WebP preview for PDFs, Word/Excel/PowerPoint/ODF
documents, spreadsheets, slides, video, audio, text/code and SVG, besides
images. Files whose preview isn't ready yet, failed, or isn't supported keep
their usual type icon. With antivirus scanning on, previews are rendered only
after a clean scan.

- **Worker tools:** the worker image ships `poppler-utils` (PDF), `ffmpeg` (video
  frames, audio cover art and waveforms), `fonts-dejavu-core` and `fontconfig` (text
  and SVG). Nothing to configure.
- **Office documents** go through the `anticloud-gotenberg` container
  (LibreOffice behind an HTTP API, `mem_limit: 1g`). Set
  `GOTENBERG_URL=http://gotenberg:3000`; leave it empty to skip office previews while
  the other kinds still render. Never publish its port (see §1).

### Optional: email

Share-by-email and emailed one-time codes need `EMAIL_FROM` plus one transport:
`RESEND_API_KEY`, or `SMTP_URL` for any SMTP server. Resend wins when both are set.

### Optional: Google Drive integration

Lets users mirror their files to their own Google Drive (Settings → Google
Drive, then "Link to Google Drive" on a file). Leave the variables unset to
keep it off.

1. Google Cloud Console → create/select a project → enable the **Google Drive API**.
2. **OAuth consent screen**: add the scope
   `https://www.googleapis.com/auth/drive.file` (non-sensitive: the app only
   sees files it created). While the app is in *Testing*, add users as test users.
3. **Credentials → OAuth client ID → Web application**. Add one authorized
   redirect URI per origin the app answers on (`APP_URL` and each
   `TRUSTED_ORIGINS` entry):
   `http://192.168.8.9:3070/api/auth/callback/google`,
   `https://cloud.example.com/api/auth/callback/google`. Google only accepts
   plain-HTTP redirect URIs for `localhost`; use an HTTPS origin otherwise.
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` and run
   `docker compose --env-file .env up -d`.

Sync runs in the worker (`DRIVE_SYNC` jobs, visible in Admin → Jobs). Google is
link-only: it never signs anyone in. OAuth tokens are stored encrypted.

---

## 6. Operations with `anticloud-cli`

The `anticloud-migrate` service is the `anticloud-cli` image with `db migrate` as its
default command. Pass another command to run it instead:

```bash
docker compose run --rm anticloud-migrate --help
```

On a workstation, add `-f docker-compose.yml -f docker-compose.desktop.yml` after
`docker compose`, as in §4.2, so the command reaches the local services.

| Command | What it does |
| ------- | ------------ |
| `db migrate` | Applies pending migrations. On an empty database it creates the whole schema, full-text search index included. Safe to repeat. |
| `db baseline` | Records the first migration as applied on a database Prisma created (§7). |
| `backfill thumbnails` | Queues previews for files that have none. `--retry-failed` also retries files that produced no preview before, e.g. after enabling Gotenberg. |
| `backfill checksums` | Computes SHA-256 for files stored before checksums existed. `--batch <n>` sets the rows read per query (default 100). |
| `backfill scans` | Queues virus scans for content never scanned. `--failed` and `--all` widen the selection (§5). |
| `cache flush` | Deletes the rebuildable caches. `--namespaces` limits it to some of `perm,filemeta,search,usage,folders,tags`. Sessions and jobs are never touched. |
| `check-config` | Validates the environment as the Rust services do at boot, without connecting to anything. |
| `openapi` | Prints the API's OpenAPI document. |
| `version` | Prints the CLI version. |

The backfills can be stopped and run again at any time.

---

## 7. Upgrade a database created by Prisma

Older versions managed the schema with Prisma. Such a database already holds the
tables, so `db migrate` would fail trying to create them. Tell the CLI once that the
first migration is already in place:

1. Back up the database (`pg_dump`) and the MinIO bucket.
2. Add `INTERNAL_API_SECRET` to `.env` (§3.1).
3. Stop the old containers:

   ```bash
   docker stop anticloud-production anticloud-worker
   ```

4. The first migration includes the full-text search column. If the old install never
   created it, run this in `psql`. It changes nothing when they already exist:

   ```sql
   ALTER TABLE "file" ADD COLUMN IF NOT EXISTS "searchVector" tsvector;
   CREATE INDEX IF NOT EXISTS "file_searchVector_idx" ON "file" USING GIN ("searchVector");
   ```

5. Record the baseline, apply the newer migrations, and drop caches written by the old
   version:

   ```bash
   docker compose run --rm anticloud-migrate db baseline
   docker compose run --rm anticloud-migrate db migrate
   docker compose run --rm anticloud-migrate cache flush
   ```

6. Start the new stack as in §4.1.

The complete production runbook, with the smoke test and the rollback, is in
[`RUST_MIGRATION.md`](RUST_MIGRATION.md) (phase R13).

---

## 8. Capacity limits

### Postgres connections

Each process keeps its own connection pool:

| Process                          | Connections at most                        |
| -------------------------------- | ------------------------------------------ |
| `anticloud-api`                  | 20 (`DATABASE_MAX_CONNECTIONS`)            |
| `anticloud-worker-rs`            | 10 (`DATABASE_MAX_CONNECTIONS`)            |
| `anticloud-production` (Better-Auth) | 10 (default of the Postgres driver, not configurable here) |
| `anticloud-cli`                  | 1 for `db`, 2 for `backfill`, while it runs |

That is about 40 connections, well under Postgres' default `max_connections` of 100.
Leave room for other applications on the same server.

`DATABASE_MAX_CONNECTIONS` sets the API **and** the worker, because both read the same
`.env`. With `DATABASE_MAX_CONNECTIONS=30` the total becomes 30 + 30 + 10. If a pool is
exhausted, requests fail after waiting 5 seconds for a connection.

### Open files and live notifications

Every open browser tab keeps one live-notification stream (Server-Sent Events) open.
Each stream costs one open file in `anticloud-api` and two in `anticloud-gateway`, on
top of uploads and downloads. Compose sets no limit, so the containers inherit the
Docker daemon's. Check what the API really got:

```bash
grep 'open files' /proc/$(docker inspect -f '{{.State.Pid}}' anticloud-api)/limits
```

If the soft limit is 1024, raise it before serving several hundred users. Merge this
into `/etc/docker/daemon.json`:

```json
{
  "default-ulimits": {
    "nofile": { "Name": "nofile", "Soft": 65536, "Hard": 65536 }
  }
}
```

Then restart Docker, which restarts **every** container on the host, and recreate the
anticloud containers so they pick the limit up:

```bash
sudo systemctl restart docker
docker compose --env-file .env up -d --force-recreate anticloud-api anticloud-gateway
```

---

## 9. Developing the Rust backend

The workspace lives in [`backend/`](backend). The host needs only Docker: cargo, clippy,
rustfmt and `sqlx-cli` run in a toolbox container defined in
[`backend/docker-compose.dev.yml`](backend/docker-compose.dev.yml). That file is a
separate Compose project with its own Postgres, Redis, MinIO and mail catcher (UI on
`http://localhost:58025`).

Run these from the repository root. `cargo` appears twice because the first is the
service name:

```bash
# once: start the services and create the schema
docker compose -f backend/docker-compose.dev.yml up -d postgres redis minio mailpit
docker compose -f backend/docker-compose.dev.yml run --rm cargo cargo run -p anticloud-cli -- db migrate

# format, lint, test
docker compose -f backend/docker-compose.dev.yml run --rm cargo cargo fmt --all
docker compose -f backend/docker-compose.dev.yml run --rm cargo cargo clippy --workspace --all-targets -- -D warnings
docker compose -f backend/docker-compose.dev.yml run --rm cargo cargo test --workspace
```

With several git worktrees, set `CARGO_SLOT` to a different name in each one. Every
worktree mounts at the same path, so a shared build directory would mix their builds.
Each slot takes its own disk space (§2). Delete one you no longer need:

```bash
docker compose -f backend/docker-compose.dev.yml run --rm cargo rm -rf /target/<slot>
```

### Changing the schema

The migrations in `backend/migrations/` are the only source of truth. Prisma's schema
is a generated mirror for Better-Auth.

1. Add a new numbered file, `backend/migrations/<next number>_<name>.sql`. Only add
   things; never edit a migration that has been applied.
2. Apply it to the development database and refresh the query data that offline builds
   use:

   ```bash
   docker compose -f backend/docker-compose.dev.yml run --rm cargo cargo run -p anticloud-cli -- db migrate
   docker compose -f backend/docker-compose.dev.yml run --rm cargo cargo sqlx prepare --workspace
   ```

3. Update the Prisma mirror from the same database, then the client. `db pull` drops
   the comments in `prisma/schema.prisma`, so restore its header afterwards:

   ```bash
   DATABASE_URL='postgresql://anticloud:anticloud_dev@127.0.0.1:56432/anticloud_dev' bunx prisma db pull
   bunx prisma generate
   ```

4. Commit the migration, `backend/.sqlx/` and `prisma/schema.prisma` together.

Never run `prisma db push`, `prisma migrate dev` or `prisma migrate reset` against a
database the CLI manages: Prisma would drop the table that records the migrations.

### Changing the API

After changing a route or its types, regenerate the OpenAPI document and the
TypeScript types built from it:

```bash
docker compose -f backend/docker-compose.dev.yml run --rm cargo sh -c 'cargo run -q -p anticloud-cli -- openapi > openapi.json'
bunx openapi-typescript backend/openapi.json -o lib/api/schema.d.ts
```

A backend test fails while `backend/openapi.json` is out of date.

---

## 10. Verify and operate

Open the app in a browser, sign in with the superadmin account, and confirm that an
upload works (this exercises the API and MinIO) and that compressing a file finishes
(this exercises the worker and Redis).

**Update to a new build:**

```bash
bash deploy.sh
```

It pulls the branch, builds, applies migrations, and swaps the API, web server and
worker one after another, waiting for each to be healthy. It prints the command that
rolls back to the previous images. `bash deploy.sh --help` lists the options. It does
not start ClamAV or Gotenberg, so use §4.1 for the first install.

**After editing `docker/caddy/Caddyfile`,** restart the gateway, because Compose does
not notice changes inside a mounted file:

```bash
docker compose restart anticloud-gateway
```

**Stop:**

```bash
docker compose down            # stop & remove containers (data lives in the
                               # external Postgres/MinIO, so nothing is lost)
```

**Apply migrations without deploying:**

```bash
docker compose run --rm anticloud-migrate
```

**Monitoring.** `GET /api/metrics` returns Prometheus metrics. The worker already runs
maintenance every 15 minutes; `GET /api/cron/expire` triggers a pass on demand. Both
need `Authorization: Bearer <CRON_SECRET>`.

---

## 11. Troubleshooting

| Symptom                                   | Likely cause / fix                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| Container exits with env validation error | A variable in `.env` is missing/invalid — the log lists exactly which one.          |
| `anticloud-api` and the worker never start | `anticloud-migrate` failed: `docker compose logs anticloud-migrate`. An "already exists" error means a Prisma-created database: do §7. |
| `ECONNREFUSED` / connection refused to Postgres/Redis/MinIO | Backing service not listening on the host gateway. Bind it to `0.0.0.0`, not `127.0.0.1`. |
| Pages load but every `/api/*` call is 404 | The browser is talking to Next.js directly. Open the gateway's address (`APP_PORT`). |
| `502` from the gateway                    | `anticloud-api` or `anticloud-production` is down or still starting: `docker compose ps -a`. |
| Uploads fail after a fresh install        | The bucket is missing: `anticloud-api` logs `failed to ensure the storage bucket exists` at boot. Check the MinIO keys and restart the API. |
| Jobs stay `PENDING` forever               | `anticloud-worker-rs` is down or can't reach Redis — check `docker compose logs anticloud-worker-rs`. |
| Login redirect loop / wrong URLs          | `APP_URL` / `BETTER_AUTH_URL` don't match the browser URL (scheme + port).           |
| Files stay "Scanning…" after first boot   | freshclam is still downloading signatures: wait for `anticloud-clamav` to turn `healthy`. Scans that ran out of retries show as failed in Admin → Quarantine; use **Rescan failed**. |
| Downloads return 423                      | The file is infected (blocked for everyone) or awaiting a scan in strict mode. Check Admin → Quarantine. |
| Office files have no preview              | `GOTENBERG_URL` unset or `anticloud-gotenberg` down. Fix it, then run `backfill thumbnails --retry-failed` (§6). |
| Remove background is slow, or says it runs on the processor | Expected on a plain `http://` address and in Firefox or Safari: browsers give no access to the graphics chip there. Open the `https://` address in Chrome or Edge. |
| Docker build fails with "no space left on device" | See the disk space table in §2.                                            |
