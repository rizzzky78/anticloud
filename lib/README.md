# `lib/` — web-side modules

What stays in TypeScript. All business logic, SQL on application tables, object
storage, the job queue, scanning, previews and email live in the Rust workspace
([`backend/`](../backend)). Next.js keeps three jobs, and everything here serves one of
them:

1. **Rendering** pages and client components.
2. **Better-Auth**, a TypeScript library, which owns sign-in, passwords, two-factor and
   sessions. It needs its own database and Redis clients.
3. **Calling the Rust API** from pages and server actions.

Before adding a module, check that it belongs to one of these. A new rule, query or
stored file belongs in `backend/`.

## Calling the Rust API

| Module | Responsibility | Rule |
|---|---|---|
| [`api/client.ts`](api/client.ts) | `api`, the typed client, and `call()`, which returns the data or throws an `AppError`. Forwards the caller's cookie, client address and request id. | Server only. Pages and server actions use it; browser code calls a server action or a same-origin `/api/*` URL. |
| [`api/schema.d.ts`](api/schema.d.ts) | Types generated from [`backend/openapi.json`](../backend/openapi.json). | **Never edit by hand.** Regenerate it (SETUP §9). |
| [`api/types.ts`](api/types.ts) | Names for the generated types that components use, and the mappers that tighten them. | Safe to import in client components. |
| [`result.ts`](result.ts) | `AppError`, `toApiError()`, and `safeAction()` / `unwrap()` for server actions. | The error codes match the Rust API's. Only `{ code, message }` reaches the client. |

## Better-Auth and its infrastructure

| Module | Responsibility | Rule |
|---|---|---|
| [`auth.ts`](auth.ts) | Better-Auth server configuration: username and password, two-factor, Google account linking, sign-in throttle, audit entries. | The only place sessions are created. |
| [`auth-client.ts`](auth-client.ts) | Better-Auth browser client. | Client components only. |
| [`auth-context.ts`](auth-context.ts) | `getCurrentUser()` for pages and server actions. | Decides what to render or where to redirect. The Rust API makes the access decisions. |
| [`auth-admin.ts`](auth-admin.ts) | Hash a password, refresh or revoke a user's sessions. | Used by `app/api/internal/auth/*`, the private bridge the Rust API calls. |
| [`db.ts`](db.ts) | Singleton `PrismaClient`. | Better-Auth, its audit entries and `scripts/` only. Application data goes through the Rust API. |
| [`redis.ts`](redis.ts) | Singleton ioredis client and key namespaces (`NS`, `redisKey`). | Sessions, sign-in throttle and the page counters. The Rust services use the same key names. |
| [`rate-limit.ts`](rate-limit.ts) | Sliding-window limits in Redis. | Used here for failed sign-ins and second-factor codes. |
| [`audit.ts`](audit.ts) | Writes audit rows for authentication events. | Every other audit row is written by Rust. |
| [`password-policy.ts`](password-policy.ts) | Password length limits. | Shared by Better-Auth, server actions and forms. |
| [`google-drive-scope.ts`](google-drive-scope.ts) | The Google Drive OAuth scope. | Linking happens in Better-Auth; syncing happens in the Rust worker. |

## Request plumbing and configuration

| Module | Responsibility | Rule |
|---|---|---|
| [`env.ts`](env.ts) | Validate `process.env` with Zod at load and export the typed `env`. | Everything in `app/`, `actions/` and `lib/` reads configuration from here. Fails fast on bad values. |
| [`client-ip.ts`](client-ip.ts) | Client address of the current request, from `X-Client-IP`. | The Caddy gateway sets that header on every request. |
| [`secure-compare.ts`](secure-compare.ts) | Constant-time comparison and bearer check. | Guards the internal bridge. |

## UI helpers

| Module | Responsibility |
|---|---|
| [`upload-queue.ts`](upload-queue.ts) | Background upload engine in the browser. |
| [`paths.ts`](paths.ts) | Folder path and file name rules for early feedback. Rust applies the same rules again. |
| [`preview-kind.ts`](preview-kind.ts) | Which in-app viewer opens a file. |
| [`ui-access.ts`](ui-access.ts) | Whether to show a control. Display only, never an access check. |
| [`view-preferences.ts`](view-preferences.ts), [`theme-palettes.ts`](theme-palettes.ts) | Layout and colour preferences, stored in the browser. |
| [`format.ts`](format.ts), [`utils.ts`](utils.ts) | Sizes, dates and `cn()` class merging. |

## Conventions

- **Server actions** in [`actions/`](../actions) are thin: validate with Zod for a quick
  error message, call the API, return an `ActionResult` through `safeAction()`. Rust
  validates again and checks access.
- **File bytes** never pass through Next.js. The browser uploads to and downloads from
  `/api/*`, which the gateway sends to Rust.
- File names are `kebab-case`; exported components are `PascalCase` (see `CLAUDE.md`).
