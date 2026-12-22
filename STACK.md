# Stack Tech

## Web (repository root)

- Next.js App Router v16+ TypeScript
- Runtime and package manager: Bun
- UI: TailwindCSS, shadcn/ui
- Auth: Better Auth (username and password, optional two-factor)
- ORM: Prisma, only as Better Auth's database adapter
- API client: openapi-fetch, typed from `backend/openapi.json`

## Backend (`backend/`)

- Rust, edition 2024, a Cargo workspace: `core`, `api`, `worker`, `cli`
- HTTP API: axum on tokio
- Database access and migrations: sqlx
- Object storage: AWS SDK for Rust (S3)
- API document: utoipa (OpenAPI)
- Toolchain: Docker only, nothing Rust-related on the host (`backend/dev.Dockerfile`)

## Services

- Gateway: Caddy
- Data: PostgreSQL, Redis (Dragonfly in production), MinIO
- Antivirus: ClamAV
- Office previews: Gotenberg

## Deployment

- Self hosted: Docker Compose (`docker-compose.yml`), updated with `deploy.sh`
- Already running containers, not managed here (Linux Ubuntu server): Postgres, Dragonfly, MinIO
