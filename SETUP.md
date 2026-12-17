# anticloud — Self-Hosted Deployment (Docker)

Step-by-step guide to run **anticloud** on a Linux server (Ubuntu Server),
served directly over plain HTTP on the intranet.

Target deployment: **http://10.54.204.59:3070**

---

## 1. Architecture

```
                         host:3070 (HTTP)
                              │
                         ┌────▼─────────────────┐
                         │ anticloud-production │   Next.js web server :3000
                         └────┬─────────────────┘
                              │     anticloud-worker  (job queue consumer)
                              │ host.docker.internal
        ┌─────────────────────┼──────────────────────────┐
    Postgres :5432       Dragonfly :6379            MinIO :9000
 (existing containers already running on this host)
```

Four containers are created by this compose project:

| Container               | Role                                                   | Ports            |
| ----------------------- | ------------------------------------------------------ | ---------------- |
| `anticloud-production`  | Next.js 16 web server (standalone), runs DB migrations | `3070` → `3000`  |
| `anticloud-worker`      | Background worker — jobs and scheduled maintenance     | none             |
| `anticloud-clamav`      | ClamAV antivirus daemon (clamd + freshclam), worker-only | none           |
| `anticloud-gotenberg`   | Gotenberg 8 (LibreOffice) for office previews, worker-only | none         |

`anticloud-clamav` and `anticloud-gotenberg` live only on the private
`anticloud-net` bridge network. **Never publish their ports**: neither clamd
(TCP 3310) nor Gotenberg (HTTP 3000) has any authentication, and anyone who can
reach clamd can send it `SHUTDOWN`.

PostgreSQL, DragonflyDB, and MinIO are **not** managed here — they are expected
to already be running on the host with their default ports published.

---

## 2. Prerequisites

- Docker Engine + Compose V2 plugin (`docker compose version`).
- Postgres, DragonflyDB, and MinIO running on the host with ports published
  (`5432`, `6379`, `9000`).
- A database and MinIO bucket (or credentials allowed to create the bucket — the
  app auto-creates the bucket on boot via `instrumentation.ts`).

> **Important — host networking:** the app containers reach the backing services
> through `host.docker.internal`, which resolves to the docker bridge gateway.
> The backing services must therefore listen on the host gateway interface
> (bind to `0.0.0.0`, not only `127.0.0.1`). If Postgres/Dragonfly/MinIO only
> listen on `127.0.0.1`, the containers will not be able to connect.

---

## 3. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and set real values. At minimum:

- `BETTER_AUTH_SECRET` — at least 32 chars: `openssl rand -base64 48`
- `CRON_SECRET` — `openssl rand -hex 32`
- `DATABASE_URL` — Postgres user/password/db
- `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` / `MINIO_BUCKET`
- `APP_URL` and `BETTER_AUTH_URL` — the primary URL the browser uses,
  including scheme + port (`http://192.168.8.9:3070`).
- `TRUSTED_ORIGINS` — any other address the app is reached on, comma-separated
  (e.g. a Cloudflare tunnel `https://cloud.oilmovement70.com`). Requests on
  hosts not listed fall back to `BETTER_AUTH_URL`. Keep the tunnel's default
  Host header (no `httpHostHeader` override) so server actions pass Next's
  origin check.
- `APP_PORT` — host port the app publishes (default `3070`).

The full contract and inline notes live in [`.env.example`](.env.example).

---

## 4. Build and start

```bash
docker compose --env-file .env up -d --build
```

This builds both images (web + worker) and starts both containers.
On first boot the web container applies database migrations
(`prisma migrate deploy`, controlled by `RUN_MIGRATIONS=true`).

Check status and logs:

```bash
docker compose ps
docker compose logs -f anticloud-production
docker compose logs -f anticloud-worker
```

Both containers should report `healthy` / `running`.

---

## 5. Create the first superadmin

After the stack is up and migrations have applied, create an initial admin
account by running the provisioning script in a one-off worker container:

```bash
docker compose run --rm anticloud-worker bun run scripts/create-superadmin.ts
```

If your deployment relies on full-text search indexes, initialize them too:

```bash
docker compose run --rm anticloud-worker bun run scripts/setup-fts.ts
```

After upgrading an existing deployment, generate previews for files that were
uploaded before previews existed (new uploads get one automatically). It is safe
to re-run: a second run queues nothing new.

```bash
docker compose run --rm anticloud-worker bun run scripts/backfill-thumbnails.ts
```

Files that produced no preview are remembered and skipped by later runs. After
installing a missing tool or enabling Gotenberg, retry them with
`--retry-failed`:

```bash
docker compose run --rm anticloud-worker bun run scripts/backfill-thumbnails.ts --retry-failed
```

Likewise, compute SHA-256 checksums (used for integrity display and duplicate
detection) for files stored before checksums existed:

```bash
docker compose run --rm anticloud-worker bun run scripts/backfill-checksums.ts
```

### Antivirus scanning (ClamAV)

Every stored binary (uploads, file-request uploads, new versions, compressed
copies) is scanned in the background by the worker after it lands in MinIO.
Uploads stay fast, and a ClamAV outage never breaks an upload. Content flagged
as infected cannot be downloaded, previewed, zipped, shared, compressed or
pushed to Google Drive, by anyone, the owner and superadmins included.

Scanning is on when `CLAMAV_HOST` is set (`.env.docker.example` sets
`CLAMAV_HOST=clamav`). Leave it empty to run without a scanner.

- **Resources:** the `anticloud-clamav` container needs about 1.2–1.6 GB of RAM
  for the signature database; compose reserves **2 GB** (`mem_limit: 2g`). The
  database (~400 MB) is kept in the `clamav-db` volume so restarts don't
  re-download it.
- **First boot:** freshclam downloads the signature database (1–5 minutes)
  before clamd starts listening, and the container reports `healthy` only after
  that. Scan jobs retry with backoff for about 30 minutes, so uploads made
  meanwhile are scanned once clamd is up. Thumbnails and other jobs are not held
  back.
- **Ports:** never publish 3310 (see the note in §1). The worker reaches clamd
  over `anticloud-net` only.
- **Strict mode** (`CLAMAV_STRICT=true`, the default): a file that is still
  being scanned, or whose scan failed, is served only to the person who
  uploaded it until it is clean. `false` blocks only infected files.
- **Size cap:** content larger than `CLAMAV_MAX_SCAN_MB` (default 512, max
  2048) is not scanned and shows a "Not scanned" badge. Keep it at or below the
  limits in [`docker/clamav/clamd.conf`](docker/clamav/clamd.conf).

Recommended rollout on an existing install:

1. Start the container with `CLAMAV_HOST` still empty and wait until
   `docker compose ps` shows `anticloud-clamav` as `healthy`.
2. Set `CLAMAV_HOST=clamav` and restart web + worker. New content is now
   scanned.
3. Queue a scan for everything stored before scanning existed. Run it
   off-hours: scans share the single worker job loop with thumbnails and ZIPs.

   ```bash
   docker compose run --rm anticloud-worker bun run scripts/backfill-scans.ts
   ```

   `--failed` also retries scans that failed, and `--all` rescans clean and
   skipped files too (to apply newer signatures). The script exits with a
   message when `CLAMAV_HOST` is unset.
4. Review **Admin → Quarantine** (superadmin only). It lists infected files
   and failed scans: rescan one, **Rescan failed** after a clamd outage,
   release a false positive (the signature stays on record), or delete the file
   permanently. Every action is written to the audit log, and owners, uploaders
   and superadmins get a security notification when a file is flagged.

To roll back, empty `CLAMAV_HOST` and restart: pending and failed files become
downloadable again, while infected files stay blocked.

### Previews for documents, video and audio

The worker renders a small WebP preview for PDFs, Word/Excel/PowerPoint/ODF
documents, spreadsheets, slides, video, audio, text/code and SVG, besides
images. Files whose preview isn't ready yet, failed, or isn't supported keep
their usual type icon. With antivirus scanning on, previews are rendered only
after a clean scan.

- **Worker tools:** the worker image installs `poppler-utils` (PDF),
  `ffmpeg` (video frames, audio cover art and waveforms), `font-dejavu` and
  `fontconfig` (text and SVG). Nothing to configure.
- **Office documents** go through the `anticloud-gotenberg` container
  (LibreOffice behind an HTTP API, ~0.5–1 GB RAM, `mem_limit: 1g`). Set
  `GOTENBERG_URL` (`.env.docker.example` sets `http://gotenberg:3000`); leave it
  empty to skip office previews while the other kinds still render. Never
  publish its port (see §1).
- **Running the worker outside Docker** (for example a Windows dev box without
  ffmpeg or Poppler on `PATH`): those kinds simply get no preview, and the
  worker logs one warning per missing tool. Install the tool, then run
  `bun run backfill:thumbnails --retry-failed`.
- **Local development:** `docker compose -f docker-compose.local.yml up -d`
  starts ClamAV on `127.0.0.1:13310` and Gotenberg on `127.0.0.1:13000`; set
  `CLAMAV_HOST=127.0.0.1`, `CLAMAV_PORT=13310` and
  `GOTENBERG_URL=http://127.0.0.1:13000` in `.env`.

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
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`, apply the
   database migration (`drive_link` table), and restart both app and worker.

Sync runs in the worker (`DRIVE_SYNC` jobs, visible in Admin → Jobs). Google is
link-only: it never signs anyone in. OAuth tokens are stored encrypted.

---

## 6. Verify

Open **http://10.54.204.59:3070** in a browser, sign in with the superadmin account, and confirm uploads work
(this exercises MinIO) and that a compression/bulk-download job completes (this
exercises the worker + Redis).

---

## 7. Operations

**Update to a new build:**

```bash
git pull
docker compose --env-file .env up -d --build
```

**Restart / stop:**

```bash
docker compose restart
docker compose down            # stop & remove containers (data lives in the
                               # external Postgres/MinIO, so nothing is lost)
```

**Apply migrations manually** (if you set `RUN_MIGRATIONS=false`):

```bash
docker compose run --rm anticloud-production bunx prisma migrate deploy
```

---

## 8. Troubleshooting

| Symptom                                   | Likely cause / fix                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| Container exits with env validation error | A variable in `.env` is missing/invalid — the log lists exactly which one.          |
| `ECONNREFUSED` to Postgres/Redis/MinIO    | Backing service not listening on the host gateway. Bind it to `0.0.0.0`, not `127.0.0.1`. |
| Uploads return 500 (`NoSuchBucket`)       | MinIO credentials can't create/access `MINIO_BUCKET`; check keys & bucket policy.   |
| Jobs stay `PENDING` forever               | `anticloud-worker` is down or can't reach Redis — check `docker compose logs anticloud-worker`. |
| Login redirect loop / wrong URLs          | `APP_URL` / `BETTER_AUTH_URL` don't match the browser URL (scheme + port).           |
| Files stay "Scanning…" after first boot   | freshclam is still downloading signatures: wait for `anticloud-clamav` to turn `healthy`. Scans that ran out of retries show as failed in Admin → Quarantine; use **Rescan failed**. |
| Downloads return 423                      | The file is infected (blocked for everyone) or awaiting a scan in strict mode. Check Admin → Quarantine. |
| Office files have no preview              | `GOTENBERG_URL` unset or `anticloud-gotenberg` down. Fix it, then run `backfill-thumbnails.ts --retry-failed`. |
