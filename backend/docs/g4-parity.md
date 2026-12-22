# G4: parity of the Rust stack with the last TypeScript build

This is the G4 run of `RUST_MIGRATION.md` R13 §1. It was done on 2026-12-22 on a local stack (`tests/parity/stack.ts`), not on staging.

- **A**: the last TypeScript build before R12 (`e2aeced`).
- **B**: the Rust stack behind the Caddy gateway, built from the commit that adds this file.
- **Data**: a fresh `db:seed` with all its files, plus three rows for cases the seed lacks (an archive job, a quarantined file, a derivative). Each run starts from the same database and bucket snapshot.

## Result

| Run | Requests | Skipped | Differences | Unexplained |
|---|---:|---:|---:|---:|
| Self-check, TypeScript against TypeScript | 418 | 0 | 0 | **0** |
| TypeScript against Rust, run 1 | 418 | 0 | 112 | **0** |
| TypeScript against Rust, run 2 | 418 | 0 | 114 | **0** |

The two runs differ by a header the gateway adds at random; see the last row of the accepted differences.

## Defects found and fixed

| Defect | Effect | Fix |
|---|---|---|
| `GET /api/files?view=search` answered 400 | The search page loads every result page after the first from this address, so scrolling search results failed | `routes/files.rs` answers with the search service. Covered by `tests/collaboration.rs` and by the e2e test "loads further results while scrolling" |
| `GET /api/files/{id}/scan-status` answered 403 to signed-out callers for private files | Wrong error for an expired session; no data was exposed | `routes/scan.rs` checks the session first and answers 401. Covered by `tests/quarantine.rs` |

## Accepted differences

The rules are in `tests/parity/accepted-diffs.json`, each with its reason. The counts are from run 2.

| Count | Difference | Why it is accepted |
|---:|---|---|
| 33 | `Cache-Control: no-store` on API answers that had none | Stricter, never looser |
| 32 | `application/json` without `;charset=utf-8` | JSON is always UTF-8 |
| 26 | User search no longer returns email and system role | Data minimisation, decided in phase 11.4 |
| 4 | `Referrer-Policy: no-referrer` on share routes | The TypeScript routes set it too, but a global header overrode it |
| 4 | The plain-text 401 of metrics and cron names its type | Same bytes |
| 5 | Avatar upload answers 200 instead of 500 | The old image lacks libvips, so `sharp` cannot load there |
| 4 | Signing out an already deleted account succeeds | It is the retry path after a delete whose session revocation failed |
| 2 | One generic message for a query that cannot be parsed | Same status and code |
| 1 | Share e-mail without recipients: the other of two problems is named first | Same status and code |
| 1 | The signed-out event stream has a JSON error body | It was empty |
| 2 | Signed-out redirects sometimes have `Content-Type: text/plain` | Caddy guesses it for about 2% of them (3 of 150, against 0 of 150 without the gateway). The body is still compared |

## Not covered

- Behaviour that needs Google Drive or an SMTP server: only the "not configured" answers are compared.
- The results of background jobs: only the queued response is compared. The worker is covered by the Rust and e2e suites.
- Rendered pages: only status and headers are compared. The e2e suite covers their content.
- ZIP downloads are compared by entry name, size and CRC-32, because the archive holds its build time.
