# R3 — Authorization (RBAC, Grants, Groups, Folders)

**Goal:** One Rust access resolver that gives **the same answer as `lib/permissions.ts` for every (user, file) pair**, plus its SQL mirror for lists and search, folder isolation and inheritance, the epoch-based permission cache, and the write and contributor gates. Every later phase authorizes only through this module.

**Depends on:** R2 **Unlocks:** R4

## 1. Scope (TS → Rust)

| TS | Rust (`core::access`) |
|----|-----------------------|
| `lib/permissions.ts` `resolveAccess`, `hasMinimumLevel` | `resolve_access(ctx) -> Option<Role>` (pure, no I/O) and `Role::at_least` |
| `getCachedAccess`, `requireAccess`, `requireContributor`, `invalidatePermCache` | `access_for(user, file_id)`, `require(user, file_id, min)`, `require_contributor`, `invalidate(user?, file?)` |
| `accessibleFilesSql`, `filterAccessibleFileIds` | `push_accessible_files(&mut QueryBuilder, user)` (alias `f`) and `filter_accessible(user, ids)` |
| `lib/folders.ts` `rankOf`, `ancestorPaths`, `folderGrantForPath`, `isIsolatedPath`, `isolationGateSql`, `getFolderAccess`, `assertCanUpload` | `core::access::folders` (same names, snake_case) |
| `lib/file-access.ts` `assertWriteAccess`, `assertNotReadOnly`, `assertEditAccess` | `core::access::write` |
| `lib/ui-access.ts` `isAdminOrAbove`, `isSuperAdmin`, `canManage` | `Role` methods (also exported in OpenAPI so the UI keeps using them) |
| `lib/with-permission.ts` | axum extractor `FileAccess<const MIN: Role>` (loads the file, resolves, rejects) |

## 2. Resolution order (must stay identical)

1. SUPERADMIN bypass.
2. Owner → ADMIN.
3. Unowned file + global ADMIN → ADMIN.
4. Highest explicit grant: direct `file_permission`, group `file_group_permission` via `group_member`, inherited `folder_permission` / folder owner on any ancestor path. System GUESTs stay read-only; no grant confers SUPERADMIN.
5. Mention-restriction gate (visibility-derived access only).
6. PUBLIC visibility: global ADMIN → ADMIN, user → VIEWER, anonymous → GUEST.

Folder isolation is applied **before** resolution: an isolated subtree gives non-members no access at all. The file password is a separate content gate (R5). Soft-delete and expiry filtering stay the caller's job, as today.

## 3. Permission cache

A port of the epoch scheme, so invalidation stays O(1):
- Keys: `perm:epoch`, `perm:epoch:u:<userId>`, `perm:epoch:f:<fileId>`; decision key `perm:<userId|guest>:<fileId>:<epochs…>`; same TTLs as TS (the epoch TTL outlives `PERM_TTL`).
- Cached value is the role name, or `"NONE"`. It is the only JSON-free cache, but it is still flushed at cutover (README §5) because the epoch values are shared.
- `invalidate(None, None)` bumps the global epoch. It is called by every grant, group, folder-share or visibility mutation, exactly where the TS code calls `invalidatePermCache`.

## 4. Steps (agent actions)

### R3.1 — Pure resolver
- `core::access::resolve` with `AccessContext { user: Option<{id, role}>, file: {owner_id, visibility, mention_restricted}, grants: GrantSet, mentioned: bool }`.
- **Accept:** a table-driven unit test with **one row per branch in §2** (≥ 30 cases, including GUEST-capped grants, an orphan file seen by ADMIN, a mention-restricted PUBLIC file, and group-plus-folder-plus-direct grants where the highest wins). Each case is transcribed from `resolveAccess` and the existing `tests/unit` permission cases.

### R3.2 — Folder model
- `core::access::folders`: path ranking, ancestors, folder grant lookup for a path, isolation check, the `isolation_gate` SQL fragment, `folder_access(user, path)` and `assert_can_upload`. Path normalisation is ported from `lib/paths.ts#normalizeFolderPath`, with its unit cases.
- **Accept:** `#[sqlx::test]` fixtures reproduce the dedicated/isolated folder cases from `plan/phase-16-folders.md` (member sees a subtree, non-member sees nothing, owner of the parent gets ADMIN on descendants).

### R3.3 — Grant loading + cached access
- `access_for` loads the file's grant set in **one query** (direct ∪ group ∪ inherited folder grants via `ancestorPaths`), then applies R3.1 and caches per §3. Adds `require`, `require_contributor` and `invalidate`.
- **Accept:** a cache hit makes zero SQL queries (asserted through a query counter on the test pool); a grant change followed by `invalidate` is visible on the next call.

### R3.4 — SQL mirror
- `push_accessible_files` and `filter_accessible` using `QueryBuilder::push_bind` only.
- **Accept:** a property-style `#[sqlx::test]` seeds a random mix of users, files, groups, folders and grants (fixed seed), then asserts `filter_accessible(u, all_ids)` == `{f | resolve(u,f) ≥ VIEWER ∧ live(f)}` for every user. This is the parity guard the TS docstring asks for ("the SQL predicates below mirror it").

### R3.5 — Write gates & extractor
- `core::access::write` (read-only flag → `READ_ONLY`, edit/manage minimums) and the `FileAccess<MIN>` extractor.
- **Accept:** unit tests show a read-only file rejects EDITOR writes with `423 READ_ONLY` but allows ADMIN config changes, matching `lib/file-access.ts`.

## 5. Risks & ceilings

- **Divergence between resolver and SQL mirror** is the classic bug here. R3.4's property test is mandatory and stays in the suite permanently.
- **Inherited-grant query cost** grows with folder depth. Like TS, it relies on the `folder_permission(path)` indexes. Add a materialised ancestor table only if R13 load tests show a regression.
