# R1 — Schema Ownership (sqlx)

**Goal:** The PostgreSQL schema moves from Prisma to versioned **sqlx migrations** in `backend/migrations/` (decision D2), without changing a single table for the running TS app. Rust gets typed rows and enums for every model.

**Depends on:** R0 **Unlocks:** R2

## 1. Current state (as found)

- `prisma/schema.prisma` declares 21 models and 7 enums. Tables are `@@map`ped to snake_case (`file`, `share_link`, `audit_log`, …), but **columns are camelCase** (`"createdAt"`, `"objectKey"`), so every Rust query quotes them.
- **There is no `prisma/migrations/` folder in the repository**, although `docker-entrypoint.sh` runs `prisma migrate deploy`. The live schema was most likely applied with `prisma db push`. The baseline must therefore be **checked against the live database**, not only against `schema.prisma`.
- `file."searchVector" tsvector` and the GIN index `file_searchVector_idx` exist outside Prisma (`scripts/setup-fts.ts`).
- Client-side defaults that Rust must reproduce: `@default(cuid())` (cuid1) on 20 models, `@default(uuid())` on `File`, and `@updatedAt` on 13 models (no DB default, `NOT NULL`).
- Enums are Postgres enum types named exactly as in Prisma (`"Role"`, `"JobType"`, `"JobStatus"`, `"ScanStatus"`, `"Visibility"`, `"DriveSharing"`, `"DriveSyncStatus"`, `"ShareLinkKind"`, `"ShareAccessEvent"`).

## 2. Migration workflow after this phase

```
edit backend/migrations/NNNN_*.sql ──► anticloud-cli db migrate ──► bunx prisma db pull ──► bunx prisma generate
                                         (Rust owns DDL)              (sync auth adapter types; user runs)
```

- Only `backend/migrations` contains DDL. `schema.prisma` becomes a **generated mirror**, so Better-Auth's Prisma adapter keeps compiling. Its header comment says so.
- `cargo sqlx prepare --workspace` refreshes `.sqlx/` after any query or schema change. The user runs it.

## 3. Steps (agent actions)

### R1.1 — Baseline migration
- The user generates the canonical DDL from the repository schema, and the agent turns it into `backend/migrations/0001_baseline.sql`:
  `bunx prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script`
  The FTS column and index from `scripts/setup-fts.ts` are appended (`ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`).
- Drift check (the user runs it against production/staging, read-only): `bunx prisma migrate diff --from-url "$DATABASE_URL" --to-schema prisma/schema.prisma --script`. Any non-empty output is reconciled **in the baseline**, so that the baseline equals what is live.
- **Accept:** applying `0001_baseline.sql` to an empty database and diffing it against the live schema (`migrate diff --from-url <fresh> --to-url <live>`) prints no statements.

### R1.2 — Baseline marking & migrate command
- `anticloud-cli db migrate` runs `sqlx::migrate!("../../migrations")`.
- `anticloud-cli db baseline`: if `_sqlx_migrations` is missing **and** table `"user"` exists, it creates `_sqlx_migrations` with sqlx's own DDL and inserts version 1 with the embedded checksum (`success = true`, `execution_time = 0`). On an empty database it refuses and points to `db migrate`. It is idempotent: when version 1 is already recorded it does nothing. It runs in one transaction and makes no DDL change to app tables.
- **Accept:** on a copy of the live database, `db baseline` then `db migrate` applies nothing and exits 0; on an empty database, `db migrate` creates the full schema; running `baseline` twice is harmless.

### R1.3 — Typed rows & enums
- `core::model`: one `FromRow` struct per table (`User`, `File`, `FileVersion`, `Folder`, `ShareLink`, `Job`, …) with `#[sqlx(rename = "camelCase")]` per field, `i64` for `BigInt`, `chrono::DateTime<Utc>` for timestamps, and `sqlx::types::Json<serde_json::Value>` for JSON columns. Enums use `#[derive(sqlx::Type, Serialize, Deserialize)] #[sqlx(type_name = "Role")]` with variants matching the Prisma names exactly.
- `core::ids`: `new_cuid()` (cuid1) and `new_uuid()` (v4), the only ID constructors.
- A compile-time guard: one `query_as!` per model selecting every column, so schema drift fails `cargo sqlx prepare`.
- **Accept:** `cargo sqlx prepare --workspace --check` passes against a baselined database; a unit test confirms `new_cuid()` matches Prisma's cuid shape (`^c[a-z0-9]{24}$`).

### R1.4 — `updatedAt` at the database (requires explicit user approval)
- `0002_updated_at_defaults.sql`: `CREATE FUNCTION set_updated_at()` that sets `NEW."updatedAt" = now()`, a `BEFORE UPDATE` trigger on the 13 tables with `@updatedAt`, and `ALTER COLUMN "updatedAt" SET DEFAULT now()`.
- This is purely additive: Prisma and Better-Auth keep setting the column themselves (same value class), and Rust no longer has to remember it. This is a schema change, so per the project rules **the agent asks before committing it**. If declined, every Rust `INSERT`/`UPDATE` sets `"updatedAt" = now()` and a review checklist item is added to R13.
- **Accept:** an `UPDATE` that omits `"updatedAt"` bumps it; an `INSERT` that omits it succeeds.

### R1.5 — Prisma demotion (documentation + mirror)
- Header comment in `schema.prisma`: "Generated mirror of backend/migrations — edit migrations, then `prisma db pull`".
- `scripts/setup-fts.ts` is marked deprecated (removed in R14).
- `docker-entrypoint.sh` is **not** changed yet (cutover R13 replaces `prisma migrate deploy` with the `anticloud-migrate` one-shot service).
- **Accept:** `bunx prisma db pull` against a baselined database reproduces the current `schema.prisma` models with no semantic diff (comments aside).

## 4. Risks & ceilings

- **Live drift** (db push history) is the main risk. R1.1's diff against live is the gate: no later phase starts until it is clean.
- **`prisma db pull` drops hand-written comments and `///` docs** in `schema.prisma`. Acceptable, since the file is a mirror now. The rationale behind each model lives in the migration files' comments.
