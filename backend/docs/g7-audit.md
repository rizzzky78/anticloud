# G7: static audit of `backend/` against the hard rules

This is the static part of gate G7 (`RUST_MIGRATION.md` R13 §1, §12.2, §7.9). It was done on branch `rust/w6e-gate-prep`, cut from `5d093a1`.

The audit covers `crates/{core,api,worker,cli}/src`. Code under `#[cfg(test)]` and in `tests/` is out of scope, because tests may unwrap and may build test-only SQL.

Scope note: sections 1 to 7 are a static audit only. The other half of G7, the review of the logic, is in [section 8](#8-security-review).

## Summary

| Rule | Result |
|---|---|
| No `format!`-built SQL | **Fixed**: 10 sites rewritten. No user data was ever interpolated. |
| No `unwrap`/`expect` outside tests and boot config | Pass. 2 documented invariants accepted. |
| Every route has an access decision | Pass. 10 public routes allow-listed with reasons; new guard test. |
| Every request DTO is validated | **Fixed**: 40 unbounded string fields capped; 2 share-link query structs moved to `ValidQuery`. 2 cases accepted. |
| Secrets only from the environment | Pass. |
| Rust never writes `session:*` | Pass. |
| Open item | `anticloud-cli cache flush` (runbook §2 step 5) does not exist yet. |

## 1. SQL

How the audit was done:
- Searched for `format!` reaching `QueryBuilder::push`, and for `sqlx::query(…)` built from a `String` or `AssertSqlSafe`.
- Checked that every static query uses the `query!`, `query_as!` or `query_scalar!` macros.
- The only non-macro query outside tests is `db.rs`: `sqlx::query("SELECT 1")`, a constant health ping.

Findings: the `QueryBuilder` paths used `qb.push(format!(…))` in 10 places. Every value interpolated there was a compile-time constant:
- `NOW_UTC`;
- `BUCKET_EXPR`;
- the `FileSort::key_expr()` enum column;
- the `ASC`/`DESC` and `>`/`<` choices;
- `&'static str` column names.

So it was not injectable, but it broke the letter of §12.2.

| File | Sites |
|---|---|
| `core/src/access/folders.rs` (`push_isolation_gate`) | 3 |
| `core/src/access/sql.rs` (`push_accessible_files`) | 4 |
| `core/src/files/list.rs` (`push_select`, `list_files_page`, `push_time_cursor`) | 4 |

**Fixed (a630dbf):**
- Each site is now a chain of `push(&'static str)` fragments plus `push_bind` for values.
- `push_time_cursor` now takes `&'static str` column names, so the compiler refuses a runtime string.
- The generated SQL text is unchanged, so no `.sqlx` files change.

`core/src/access/testing.rs` still uses `AssertSqlSafe(format!(…))`. It is `#[cfg(test)]` fixture seeding, so it is accepted.

## 2. `unwrap` / `expect` / `panic`

Clippy already enforces this rule. `unwrap_used`, `expect_used` and `panic` are `warn` in `[workspace.lints]`, and the merge gate runs with `-D warnings`. `clippy.toml` allows them only in tests. I searched for local `#[allow(clippy::unwrap_used | expect_used | panic)]` outside tests.

Accepted (§7.3 allows documented invariants):
- `core/src/crypto.rs` `mac()`: `Hmac::<Sha256>::new_from_slice(..).expect(..)`. HMAC accepts keys of any length, so this cannot fail.
- `core/src/crypto.rs` `scrypt_params()`: `scrypt::Params::new(CONST…).expect(..)`. The parameters are constants with known-valid values.

Every other `unwrap()`/`expect()` in `src/` is inside a `#[cfg(test)]` module (`api/src/error.rs`, `api/src/openapi.rs`, `cli/src/backfill.rs`, `worker/src/handlers/render/tests.rs`, …).

## 3. Access decision on every route

How the audit was done: I read all 134 handler registrations in `api/src/routes/*.rs` and checked each handler's parameters for an auth extractor: `CurrentUser`, `MaybeUser`, `RequireRole<M>`, `FileAccess<M>` or `CronSecret`.

`MaybeUser`-only handlers decide access in the handler or the service, and each was read:
- `GET /api/files/{id}` and `GET /api/files/{id}/versions/{version_id}`: `readable_file` / `readable_version` call the access resolver, then the scan gate.
- `GET /api/jobs/{id}/download`: 401 for anonymous callers; `job_archive` allows only the requester or a SUPERADMIN.
- `GET /api/avatars/{user_id}`: 401 for anonymous callers.
- `GET /api/files`, `GET /api/v1/public/files/{id}`, `POST /api/v1/files/{id}/unlock`, `GET /api/v1/folders/children` and `GET /api/v1/folders/paths`: anonymous callers resolve to the public view through the same SQL access filter (`push_accessible_files`, the isolation gate) or the file resolver.

Routes with no auth extractor, all public by design:

| Route | Reason |
|---|---|
| `GET /healthz`, `GET /api/health` | liveness, no data |
| `GET /readyz` | readiness, dependency status only |
| `GET /api/files/p/{token}` | permanent URL; the HMAC-checked token is the credential |
| `GET /api/v1/public/share/{token}` | share-link landing; the token plus its password, OTP and view-cap gates |
| `POST /api/s/{token}/open`, `POST /api/s/{token}/otp` | share-link gates; rate-limited per link and client |
| `GET /api/s/{token}`, `GET /api/s/{token}/zip`, `POST /api/s/{token}/upload` | token plus grant cookie; upload needs an upload-enabled link |

**Added (a1b572e):** `api/tests/route_access.rs`.
- It reads the `.route(…)` registrations, as `tests/openapi.rs` does, and finds each handler's signature.
- It fails when a route without an auth extractor is missing from `PUBLIC_ROUTES`, and when a listed route no longer qualifies.
- It needs no database.

## 4. Request DTO validation

Every JSON body and query goes through `ValidJson<T>` / `ValidQuery<T>` (`T: Validate`). But 40 `String` / `Option<String>` / `Vec<String>` fields carried no rule. Their real checks (TS-identical messages) happen in the core services, so nothing bounded them at the edge except the body limit.

**Fixed (b0ef800):** I added `length(max = N, message = "Input is too long")` to those fields, with N well above each TS limit. That way, inputs within the TS limits still get the services' exact TS messages, and only absurd inputs stop at the edge.

| Field kind | Cap | TS limit |
|---|---|---|
| paths | 4096 | 2048 |
| names | 2048 | — |
| ids | 256 | — |
| ISO instants | 64 | — |
| passwords | 1024 | 128 |
| disable reason | 1000 | 280 |
| note body | 200 000 | 100 000 |
| tag value | 256 | 64 |
| comma-separated tags | 2048 | — |
| search `q` | 1024 | — |

Fields per file:
- `admin_users.rs`: `CreateUserBody` (name, email, username, password), `DisabledBody.reason`, `ResetPasswordBody.password`, `DeleteQuery.transfer_to_user_id`.
- `audit.rs`: `AuditLogQuery` (start_date, end_date).
- `files.rs`: `ListQuery.folder_path`, `RenameBody.display_name`, `MoveBody.folder_path`, `TtlBody.expires_at`, `BulkBody.file_ids` (item count), `PasswordBody.password`, `UnlockBody.password`.
- `folders.rs`: `CheckUploadBody` (path, new_name), `CreateFolderBody` (parent_path, name), `ConfigureBody.path`, `RenameBody` (path, name), `MoveBody` (path, new_parent_path).
- `notes.rs`: `SaveNoteBody.body`.
- `search.rs`: `SearchQuery` (tags, uploader_id, mime_type, start, end).
- `share_links.rs`: `FolderLinksQuery.folder_path`.
- `shares.rs`: `GrantFileRoleBody` (target_user_id, expires_at), `ShareFolderBody` (path, expires_at), `FolderPathQuery.path`.
- `tags.rs`: `AddTagBody.value`, `AutocompleteQuery.q`.
- `users.rs`: `SearchQuery.q`.
- `public_share.rs`: `PageParams` (dir, file) and `ContentParams` (file, preview) were plain `Query<T>`. They now derive `Validate` with caps and use `ValidQuery`. `dir` was already normalised and confined to the link root in core (`resolve_link_dir`).

Accepted:
- `downloads.rs` `ContentQuery` (`?preview=1`, `?download=1`): the flags are only compared with `"1"` and never reach a service.
- `public_share.rs` `POST /api/s/{token}/open` reads its body leniently on purpose (`OpenBody`, TS parity: a malformed body is the action's "Invalid request." answer, not a 400). `share_links::open_share_link` validates it first with `OpenInput::is_valid()`.

## 5. Secrets

- `std::env::var` appears in `src/` only in `core/src/config.rs` (`Config::from_env`). All other hits are inside `#[cfg(test)]` modules or test fixtures that read `TEST_*` variables.
- Secrets are `secrecy::SecretString` in `Config` (`BETTER_AUTH_SECRET`, `CRON_SECRET`, `INTERNAL_API_SECRET`, `MINIO_SECRET_KEY`, `GOOGLE_CLIENT_SECRET`, `RESEND_API_KEY`, `SMTP_URL`, `DATABASE_URL`, `REDIS_URL`), and the derived `Debug` prints `[REDACTED]`.
- No secret-looking string literals were found outside tests. Test fixtures use obviously fake values.
- Google, Gotenberg, Resend and the auth bridge get their base URLs from config only (no SSRF).

## 6. `session:*` keys

- `Namespace::Session` is used exactly once: a `GET` in `core/src/session.rs::current_user`, which reads Better-Auth's secondary storage.
- No `SET`, `DEL`, `EXPIRE` or `SCAN`-and-delete touches it.
- `cache::del_by_prefix` has one caller, `files::meta::bust_all_file_meta`, scoped to `Namespace::Filemeta`.

## 7. Open item (not fixed here)

The cutover runbook (R13 §2 step 5, rollback §3 step 3) runs `anticloud-cli cache flush --namespaces perm,filemeta,search,usage,folders,tags`, but `crates/cli/src/main.rs` has no `cache` subcommand yet.

It has to exist before the R13 rehearsal. When it is built, it must refuse every namespace outside that list (`session`, `ratelimit`, `job`, `share`, `metrics`) and delete through the `cache::del_by_prefix` namespace helpers, never with `FLUSHDB`.

## 8. Security review

This is the logic half of G7, done by work package W7-E on branch `claude/w7e-security-review-87eece`, cut from `1c2833b`.

- **Scope:** all of `crates/{core,api,worker,cli}/src`, the Next.js auth bridge, `proxy.ts`, the Caddyfile and the service wiring in `docker-compose.yml`. Each area was compared with the TypeScript it replaced (`e2aeced`).
- **Method:** reading the code, then a regression test for every confirmed finding. The tests are in `api/tests/security_review.rs` and next to the worker handlers. No scanner and no live attack on a deployed stack was used.
- **Severity:** high = another user's private content can be read or lost; medium = the same, but only with a precondition or a race; low = limited impact or a hardening gap.
- **Origin:** "TS" means the old backend had the same flaw; "port" means Rust introduced it.

### Verdict per area

| Area | Verdict |
|---|---|
| Access: files, folders, groups, shares, isolation, guests, trash, versions, thumbnails, archives | F1, F2, F8, F12 and F13 fixed. Every write route resolves access for the id it writes; no route trusts an id from another object. |
| Identity: cookie, Redis lookup, disabled users, role changes, internal secret, forged headers | Pass. The cookie signature is checked before Redis is read, disabled and deleted users are refused, and secrets are compared in constant time. A client-sent `X-Client-IP` or `X-Internal-Secret` has no effect without the secret. |
| Share links: token, grant, OTP, password, expiry, limits, folder drops | F4, F6 and F7 fixed. Download, view and upload caps are single conditional updates, so they hold under concurrency. |
| Bytes: names, ranges, content type, disposition, sandbox, size, quota, scan gate | F3 and F5 fixed. Object keys never contain user input. Active types are served as attachments or in a sandbox. |
| CSRF, rate limits, cron and metrics bearer | Pass. Cookie-authenticated writes check `Origin`; when Redis is down the request is refused, not let through. |
| Worker: archives, render tools, SSRF, temp files, idempotency, cancellation, locks | F9, F10 and F11 fixed. No shell is involved, ffmpeg protocols and formats are allow-listed, no lock is held across an await, and a retry never duplicates a result. |
| Error bodies and logs | F11 and F12 fixed. Internal errors reach the client as a fixed message only. |

### Findings

| ID | Severity | Origin | Scenario | Fix |
|---|---|---|---|---|
| F1 | High | TS | A folder that holds files but has no `folder` row could be claimed by anyone: create a folder at that path (or move one onto it) and become its manager, with access to every private and trashed file below. | `918a397`: creating or moving a folder is refused with `409` when other people's files, trash or folders are already there. Own files never block it. |
| F4 | High | TS | A share link on a folder also listed, served and zipped the contents of isolated folders below it, for anyone with the link. | `6276606`: isolated subfolders are left out of the listing, the file route and the ZIP. A link on the isolated folder itself still works. |
| F2 | Medium | port, prune TS | Deleting or pruning a version while it was being restored removed the object the live file had just taken over, so the content was lost. | `82142e4`: an object is removed only by the statement that deleted its row; the loser of the race gets `404`. |
| F3 | Medium | TS | If pruning old versions failed after a replace had been committed, the cleanup path removed the new live object. | `82142e4`: pruning logs its error and never fails the replace or restore. |
| F9 | Medium | TS | The gzip copy of a public file restricted to mentioned users lost that restriction and the expiry date, so everyone could read the copy. | `8473467`: the copy takes every access rule from the source row at insert time. |
| F10 | Medium | TS | Google Drive sync kept pushing new content to the linked account after its user was disabled or lost access to the file. | `b3574cd`: content is synced only while the linking user is active and can read the file. Unsharing and trashing the copy still work. |
| F13 | Medium | TS | A folder renamed, moved or deleted while an upload into it was running left the new file at the old path, outside the isolation it was uploaded under. A public file became visible to everyone. The lock written for this in Rust was never called. | `45f5034`: the insert takes the folder-tree lock and answers `409` when the folder is gone. Deleting a folder takes the lock too. |
| F8a | Medium | TS | Promoting a derivative checked access to the original only, ignored the read-only flag, kept the wrong checksum and could overwrite a concurrent replace. | `e69e77d`: both files need manage access, read-only is respected, the checksum moves along, and a concurrent change gives `409`. |
| F5 | Low | TS | Parallel uploads all passed the quota check before any of them was stored. | `45f5034`: the quota is checked again in the transaction that stores the row, one owner at a time. |
| F6 | Low | TS | Two simultaneous submissions of one OTP code were both accepted. | `f11cafa`: only the request that deletes the code is accepted. |
| F7 | Low | port | The file unlock cookie took `Secure` from `APP_URL`, not from the origin in use. | `213c1db`: it now uses the request origin, like the share-link cookie. |
| F8b | Low | TS | Cached metadata was served for up to 5 minutes after a file expired. | `e69e77d`: the expiry is checked on cached records too. |
| F8c | Low | TS | The detail view named a file's derivatives and source even when the viewer could not open them. | `e69e77d`: related files are filtered by access. |
| F8d | Low | TS | An owner whose membership of an isolated folder ran out kept access for up to 5 minutes. | `e69e77d`: the cache entry ends with the membership. |
| F11 | Low | TS | An ffmpeg error quoted its input, a presigned storage URL, in the job row and the log. | `fe5258a`: URLs are replaced before the error is stored. |
| F12 | Low | TS | The manifest of a bulk ZIP named files the requester may not see. | `6f27c8c`: only the id they sent is printed. |

F1 also closes two smaller gaps in the same functions. Moving a folder no longer tells a non-manager whether the destination exists, and two opposite moves can no longer deadlock.

### Accepted risks

All of these are low, and most match the behaviour of the old backend.

| Risk | Why accepted |
|---|---|
| An open event stream continues after sign-out or disabling until the client reconnects. | It carries only that user's own notifications. |
| Share links stay active when their creator is disabled or stops managing the target. | Same as before; managers and admins can revoke them. |
| The gate page of a protected link shows the file name, and anyone with the link can request an OTP mail. | The recipient needs the name; the mails are rate limited and go only to the stored address. |
| A manager of a parent folder can move or delete a tree that contains an isolated folder. | Isolation protects reading, not the structure managed above it. |
| An owner still sees their own trashed files from an isolated folder they left. | Only names of their own files. |
| Search pages can be up to 5 minutes stale after a time-limited grant ends. | Opening the file is checked separately. |
| Notifications show the current name of a file the reader can no longer open. | Name only. |
| Members of a group can be seen, with email, by signed-in users. | Needed by the sharing dialog. |
| A client inside the private network can choose its own `X-Forwarded-For`. | `trusted_proxies private_ranges` is needed behind another proxy; it affects rate-limit keys and audit addresses, not access. |
| Caddy does not strip a client's `X-Internal-Secret`. | Useless without the secret; stripping it would be extra protection. |
| Compressed copies are not checked against the quota. | A copy is bounded by its source, and it counts towards the next check. |
| Job recovery assumes one worker process. | This is how compose runs it. |
| Gotenberg shares the application network, so LibreOffice could request internal services while it converts a crafted document. | Those services need credentials. A separate network for Gotenberg is recommended. |

### Tests

- **G1 and G2:** `cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D warnings` pass. The eight unused workspace dependencies are gone (`5edd58d`).
- **G3 before the review:** 358 of 359 tests passed. `folder_rename_rewrites_a_large_subtree_in_one_transaction` failed because its 2 s limit measured the load of the host: the rename took 3 to 10 s there, and the bare SQL statement alone 2.1 s. It now asserts that one statement rewrites all rows (`22cc245`). The 2 s target of R5.3 was therefore not confirmed; measure it on the target machine.
- **G3 after the review:** all 372 tests pass, none ignored. 371 ran on the final code. `two_gib_upload_stays_under_150_mib_rss` passed in the run just before and was not repeated, because the disk was nearly full; only a test and the order of two functions changed in between.
- **Self-skipping:** `smtp_delivers_share_email_to_mailpit` skips when `TEST_SMTP_URL` is unset. The toolbox sets it, so it ran.

No high or medium finding is open.
