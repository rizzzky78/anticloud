# R8 — Admin & Operations Endpoints

**Goal:** The admin consoles and operational surfaces move to Rust: user lifecycle (through the auth bridge), system roles, quotas, user search, the jobs console, quarantine, recycle bin, `/api/metrics` and `/api/cron/expire`.

**Depends on:** R7 **Unlocks:** R12

## 1. Endpoint inventory

| TS source | Rust | Notes |
|-----------|------|-------|
| `actions/admin-users.ts` `createUserAccount` | `POST /api/v1/admin/users` | Bridge `hash-password` → insert `user` + `account` (`providerId = "credential"`, `accountId = userId`, same as TS) in one transaction; audit |
| `setUserDisabled` | `PUT /api/v1/admin/users/:id/disabled` | Sets `disabledAt/disabledReason`, then bridge `revoke-sessions` |
| `signOutUserEverywhere` | `POST /api/v1/admin/users/:id/sign-out` | Bridge `revoke-sessions` |
| `resetUserPassword` | `POST /api/v1/admin/users/:id/password` | Bridge `hash-password` → upsert credential account → bridge `revoke-sessions` |
| `deleteUserAccount` | `DELETE /api/v1/admin/users/:id` | File ownership handling exactly as TS (phase 22.3), bridge `revoke-sessions` before row delete |
| `actions/roles.ts#setSystemRole` | `PUT /api/v1/admin/users/:id/role` | SUPERADMIN-only rules from phase 11.1; perm epoch bump; bridge `refresh-sessions` |
| `actions/users.ts` `searchUsers`, `getUsers`, `setUserQuota` | `GET /api/v1/users/search?q=`, `GET /api/v1/admin/users`, `PUT /api/v1/admin/users/:id/quota` | Data minimisation of phase 11.4 (search returns only id, name, username, image) |
| `actions/jobs.ts` `getJob`, `retryDeadJob`; admin jobs page data | `GET /api/v1/jobs/:id` (owner or SUPERADMIN), `POST /api/v1/admin/jobs/:id/retry`, `GET /api/v1/admin/jobs` (filters, paging, queue depth) | `retry` = `core::jobs::retry` (R9) |
| `actions/scan.ts` `rescanFile`, `releaseFile`, `rescanFailed`, `deleteQuarantinedFile`; `actions/scan-status.ts`; quarantine page data | `POST /api/v1/files/:id/rescan`, `POST /api/v1/admin/quarantine/:id/release`, `POST /api/v1/admin/quarantine/rescan-failed`, `DELETE /api/v1/admin/quarantine/:id`, `GET /api/v1/files/:id/scan-status`, `GET /api/v1/admin/quarantine` | Audited, SUPERADMIN where TS requires it |
| Admin recycle bin page data (`listDeletedFilesForUser` admin scope) | `GET /api/v1/admin/recycle-bin` | |
| `GET /api/metrics` | `GET /api/metrics` | Bearer `CRON_SECRET` (constant-time); same Prometheus metric names and types, built from Redis `metrics:*` counters + DB gauges (scan status counts, job counts) + clamd ping |
| `GET /api/cron/expire` | `GET /api/cron/expire` | Bearer `CRON_SECRET`; runs `core::maintenance::run` under its lock (R9) and returns the report JSON |

## 2. Steps (agent actions)

### R8.1 — User lifecycle via bridge
- Create, disable, sign out everywhere, reset password, delete, with bridge calls per §1.
- **Accept:** a user created by Rust can sign in through Better-Auth with the given password; a disabled user's open browser session gets `401` from Rust on the next request and is redirected by Next.js; a bridge outage makes these endpoints fail with `500` and change nothing (DB write rolled back when the bridge call comes first, or compensated when it comes after — order per action documented in code).

### R8.2 — Roles, quotas, user search
- **Accept:** an ADMIN cannot promote anyone to SUPERADMIN (`403`); after a role change the target's next Rust request sees the new role (bridge refresh); search results expose no email address.

### R8.3 — Jobs console & quarantine & recycle bin
- **Accept:** retrying a `DEAD_LETTER` job requeues it on the correct lane (`job:scan:queue` for `VIRUS_SCAN`); releasing a quarantined file sets `CLEAN`, audits it and notifies the uploader as in phase 25.7.

### R8.4 — Metrics & cron
- **Accept:** `curl -H "Authorization: Bearer $CRON_SECRET" /api/metrics` produces the same metric names as TS (diffed by name and type, not by value); a wrong bearer → `401` in constant time.

## 3. Risks & ceilings

- **Bridge ordering:** for create/reset, the hash is fetched **before** the transaction, so a bridge outage changes nothing. For disable/delete, the DB change is committed **first**, which stops new sign-ins through Better-Auth's `session.create` hook. Sessions are revoked **after**, with 3 retries. If revocation still fails, the endpoint returns `500` ("account disabled; sessions not yet revoked, retry"). Existing sessions then stay valid until the admin retries, because R2.1 reads `disabledAt` from the session snapshot. This is the **same residual gap as today's TS** (`db.user.update` then `revokeAllUserSessions`), so it is parity, not a regression. Close it later by having `AuthUser` check a `disabled:<userId>` marker if that ever matters.
