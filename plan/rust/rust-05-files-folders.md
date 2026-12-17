# R5 — Files, Folders & Lifecycle

**Goal:** All file and folder metadata operations move to Rust: keyset listings, folder entities and their operations, rename/move/visibility, stars and recents, soft delete/recovery/TTL, read-only and mention gates, file passwords, permanent tokens, versions, duplicates/integrity and the storage dashboard. Each server action in `actions/files.ts`, `actions/folders.ts`, `actions/file-config.ts`, `actions/stars.ts`, `actions/versions.ts` and `actions/duplicates.ts` gets a `/api/v1` endpoint with the **same input rules and the same result shape**.

**Depends on:** R4 **Unlocks:** R6

## 1. API conventions (apply from here on)

- JSON endpoints live under **`/api/v1/<domain>`**. Success → `200`/`201` with the DTO; failure → `{code,message}` (R0).
- A server action `foo(input) → ActionResult<T>` becomes an endpoint returning `T`, and the R12 wrapper rebuilds `ActionResult` (`{ok:true,data}` / `{ok:false,error}`), so components stay untouched.
- Every DTO derives `Serialize/Deserialize`, `validator::Validate` and `utoipa::ToSchema`. The OpenAPI document is served at `/api/v1/openapi.json` (internal only, never through Caddy) and exported by `anticloud-cli openapi`.
- RSC data loaders (`lib/file-list.ts`, `lib/folders.ts#getFolderAccess`, …) become `GET` endpoints as well. R12 replaces direct `lib/*` imports in pages with these.
- Cache invalidation (`bustFileMeta`, `bustStorageUsage`, folder caches, search epoch, perm epoch) happens in the **service**, at the same points as in TS.

## 2. Endpoint inventory

| TS source | Rust endpoint(s) |
|-----------|------------------|
| `lib/file-list.ts` `listFilesPage`, `listFilesGrouped`, `getImmediateSubfolders`, `listUserFolderPaths`, `listStarredFilesPage`, `listRecentFilesPage`, `listDeletedFilesForUser` + `GET /api/files` | `GET /api/files` (same query contract, keyset cursors byte-compatible), `GET /api/v1/folders/children?path=`, `GET /api/v1/folders/paths` |
| `lib/file-meta.ts` `getFileMeta` | `GET /api/v1/files/:id` (detail DTO incl. access level, lock state, scan phase, drive state flags) |
| `actions/files.ts` `renameFile`, `moveFile`, `setVisibility` | `PATCH /api/v1/files/:id` `{displayName?}`, `POST /api/v1/files/:id/move`, `PUT /api/v1/files/:id/visibility` |
| `actions/folders.ts` (12 actions) | `GET /api/v1/folders/info`, `GET /api/v1/folders/targets`, `POST /api/v1/folders/check-upload`, `POST /api/v1/folders/conflicts`, `POST /api/v1/folders`, `PATCH /api/v1/folders/:id` (configure/rename), `POST /api/v1/folders/:id/move`, `DELETE /api/v1/folders/:id`, folder shares → R7 |
| `actions/file-config.ts` `setTTL`, `softDeleteFile`, `bulkSoftDeleteFiles`, `recoverFile`, `restoreFile`, `deleteFilePermanently`, `setReadOnly`, `setMentionRestricted`, `setFilePassword`, `unlockFile`, `generatePermanentToken`, `revokePermanentToken` | `PUT /api/v1/files/:id/ttl`, `DELETE /api/v1/files/:id` (soft), `POST /api/v1/files/bulk-delete`, `POST /api/v1/files/:id/recover`, `POST /api/v1/files/:id/restore`, `DELETE /api/v1/files/:id/permanent`, `PUT /api/v1/files/:id/read-only`, `PUT /api/v1/files/:id/mention-restricted`, `PUT /api/v1/files/:id/password`, `POST /api/v1/files/:id/unlock` (sets `ac_file_<id>` cookie, see R12 cookie relay), `POST/DELETE /api/v1/files/:id/permanent-token` |
| `actions/stars.ts` | `PUT /api/v1/files/:id/star` `{starred}`, `GET /api/v1/files/:id/star` |
| `actions/versions.ts` + `lib/versions.ts` | `GET /api/v1/files/:id/versions`, `POST /api/v1/files/:id/versions/:vid/restore`, `DELETE /api/v1/files/:id/versions/:vid` |
| `actions/duplicates.ts`, `lib/duplicates.ts` | `GET /api/v1/files/:id/integrity` |
| `lib/quota.ts` `usageByCategory`, `usageByOwner`, and the raw SQL in `app/(app)/storage/page.tsx` | `GET /api/v1/storage/summary` (own + admin views, gated by role) |
| `actions/compress.ts` `compress`, `promoteDerivative` | `POST /api/v1/files/:id/compress` (enqueue `COMPRESSION`), `POST /api/v1/files/:id/promote-derivative` |
| `lib/maintenance.ts#hardDeleteFile` | `core::files::hard_delete` (shared with worker purge) |
| Folder bulk path rewrites (`actions/folders.ts` raw `executeRaw` on rename/move) | single transaction, `SELECT … FOR UPDATE` on the folder row, prefix rewrite with bound parameters |

## 3. Steps (agent actions)

### R5.1 — Listings
- `core::files::list` (keyset pagination, sort enums, date buckets, isolation gate + accessible-files predicate from R3) and `GET /api/files`, `/api/v1/folders/children`, `/api/v1/folders/paths`.
- **Accept:** for a seeded dataset, Rust and TS return identical ids, order and `nextCursor` across 5 pages for each view × sort × dir; a cursor issued by TS works in Rust (in-flight infinite lists survive cutover).

### R5.2 — File detail + metadata mutations
- `GET /api/v1/files/:id`, rename/move/visibility, stars, recent tracking. Name rules (`sanitizeDisplayName`, `splitExtension`, `nextFreeName`, `displayNameSchema`) ported with their unit cases.
- **Accept:** a rename to a taken name → `409 CONFLICT` with the TS message; a visibility change bumps the perm epoch and search epoch; a move into an isolated folder the user isn't a member of → `403`.

### R5.3 — Folder entities & operations
- Folder create, configure (dedication fields), rename, move, delete (cascade to soft delete, same as TS), upload-target checks and conflict detection.
- **Accept:** renaming a folder with 10 000 descendants rewrites every path in one transaction (< 2 s on the test machine) and a concurrent upload into the old path either lands before (and is rewritten) or fails with `CONFLICT`, never in an orphan path.

### R5.4 — Lifecycle & configuration
- TTL, soft delete/bulk/recover/restore, permanent delete (`hard_delete`: rows → objects → caches → Drive delete job), read-only, mention-restricted, file password + unlock, permanent token (24 random bytes, base64url, like `generatePermanentToken`).
- **Accept:** `hard_delete` removes the file row, its versions, thumbnails and derived objects; a failed object removal does not leave a row pointing at nothing (rows first, orphan objects collected by the R9 sweep, as in TS).

### R5.5 — Versions, integrity, compression trigger, storage dashboard
- Endpoints per §2.
- **Accept:** restoring version *n* creates a new version from the current content (same semantics as `restoreFileVersion`); the storage summary numbers equal the TS page's for the seeded dataset.

## 4. Risks & ceilings

- **Keyset cursor compatibility** (R5.1) matters only during the cutover minute. If it cannot be byte-identical, the UI already recovers by reloading the first page; document that in R13 instead of forcing compatibility.
- **`actions/folders.ts` is the largest action file (725 lines)**. Port it action by action, with the TS file open as the spec, never "from memory".
