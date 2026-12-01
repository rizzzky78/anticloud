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

Two containers are created by this compose project:

| Container               | Role                                                   | Ports            |
| ----------------------- | ------------------------------------------------------ | ---------------- |
| `anticloud-production`  | Next.js 16 web server (standalone), runs DB migrations | `3070` → `3000`  |
| `anticloud-worker`      | Background worker — jobs and scheduled maintenance     | none             |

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

After upgrading an existing deployment, generate thumbnails for images that
were uploaded before thumbnails existed (new uploads get one automatically):

```bash
docker compose run --rm anticloud-worker bun run scripts/backfill-thumbnails.ts
```

Likewise, compute SHA-256 checksums (used for integrity display and duplicate
detection) for files stored before checksums existed:

```bash
docker compose run --rm anticloud-worker bun run scripts/backfill-checksums.ts
```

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
