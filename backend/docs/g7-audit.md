# G7: static audit of `backend/` against the hard rules

This is the static part of gate G7 (`RUST_MIGRATION.md` R13 §1, §12.2, §7.9). It was done on branch `rust/w6e-gate-prep`, cut from `5d093a1`.

The audit covers `crates/{core,api,worker,cli}/src`. Code under `#[cfg(test)]` and in `tests/` is out of scope, because tests may unwrap and may build test-only SQL.

Scope note: this is a static audit only. The `/security-review` pass on the diff, the other half of G7, runs separately.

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
