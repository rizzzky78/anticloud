<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Project Rules

### Tech Stack

- Next.js v16+ (app router)
- TypeScript (web), Rust (backend)
- PostgreSQL
- Redis
- MinIO
- sqlx (Rust): all application SQL and the migrations
- PrismaORM: only Better-Auth's database adapter
- Better-Auth
- shadcn/ui

### Rust Backend

All business logic, SQL, file bytes and background jobs live in the Rust workspace `backend/`. Next.js renders pages, hosts Better-Auth and calls the Rust API. Full standards: `RUST_MIGRATION.md` §7 and §12.2. Read them before changing Rust code.

**Stack:** Rust edition 2024, tokio, axum, sqlx, redis, aws-sdk-s3, utoipa, clap. Every version lives in `backend/Cargo.toml` `[workspace.dependencies]`. Several are newer majors than common examples, so read the crate's docs before using its API.

**Layout:**

- `backend/crates/core`: domain logic, SQL, storage, queue, config. No HTTP types.
- `backend/crates/api`: axum routes, thin adapters over `core`. One file per domain in `src/routes/`.
- `backend/crates/worker`: job consumer, handlers, scheduled maintenance.
- `backend/crates/cli`: `anticloud-cli` (`db`, `backfill`, `cache`, `openapi`, `check-config`).
- `backend/migrations`: sqlx migrations, the source of truth for the schema.
- `backend/.sqlx`: committed query data for offline builds.

**Hard rules:**

- Secrets come from the environment only, read once by `core::config` and validated at boot. Add every new variable to `.env.example`.
- No custom auth. Rust verifies Better-Auth sessions; it never hashes user passwords, issues sessions or writes `session:*` keys. Those go through `app/api/internal/auth/*`.
- SQL uses the sqlx macros with bound parameters. Never build SQL with `format!`. Dynamic filters and sorting use `sqlx::QueryBuilder` with `push_bind`, and sort columns come from enums.
- Validate every request DTO (`validator`) and normalise paths and names before calling a service.
- Every route has an explicit access decision, or a documented reason to be public.
- Handlers return `AppError` codes. Unexpected errors are logged and answered as `INTERNAL`, without details.
- No `unwrap()` or `expect()` outside tests, boot-time config and documented invariants. `unsafe` is forbidden.
- Module files are `snake_case.rs`, because the Rust compiler requires it. This is the only exception to the kebab-case rule; crate names stay kebab-case.
- Doc comments use `///` and `//!`. No `// -----` separators.
- Never drop tables or flush Redis wholesale. Use `anticloud-cli cache flush` for caches.

**Schema changes:** add a new, additive sqlx migration in `backend/migrations`, then regenerate the mirror with `prisma db pull`. Never edit an applied migration, never edit `prisma/schema.prisma` by hand, and never run `prisma db push` or `prisma migrate` on this database.

**API changes:** regenerate `backend/openapi.json` and `lib/api/schema.d.ts`. Never edit either by hand.

**Commands:** the host has no Rust toolchain. Cargo runs in Docker through `backend/docker-compose.dev.yml` (`SETUP.md` §9). Unlike the web app, finished Rust work is checked once with `cargo fmt`, `cargo clippy` and `cargo test` (`RUST_MIGRATION.md` §10).

### Coding Standards
