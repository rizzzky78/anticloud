# R13 — Parity Verification & Big-Bang Cutover

**Goal:** Prove the Rust stack is behaviourally equivalent, then switch production in **one release** (D4) with a rehearsed rollback.

**Depends on:** R12 **Unlocks:** R14

## 1. Parity gates (all must pass before the release)

| Gate | How | Pass condition |
|------|-----|----------------|
| G1 — Unit/integration | `cargo test --workspace` against `docker-compose.test.yml` | green |
| G2 — Cross-stack contracts | the permanent tests from R2.1, R4.2, R7.4, R9.1, R11.3 (cookies, hashes, tokens, queue, OAuth tokens) | green |
| G3 — Resolver parity | R3.4 property test + R6.6 search parity | green |
| G4 — HTTP shadow diff | `tests/parity/` script (Bun) replays a recorded request set (≈ 300 requests: every route × role × edge case) against the **last pre-R12 build** and the Rust stack on two copies of the same DB/bucket snapshot, then compares status, `{code}`, security headers and normalised JSON (ids/timestamps masked) | 0 unexplained diffs; each accepted diff is listed in the step PR |
| G5 — E2E | the existing Playwright suite (`bun run test:e2e`) against the full new topology (Caddy + web + api + worker) | green |
| G6 — Load | `oha` against staging: 200 concurrent list requests, 20 parallel 1 GiB uploads, 50 ranged media streams, 1 000 SSE clients | p95 ≤ TS baseline; API RSS < 512 MiB; worker RSS < 1 GiB; no 5xx |
| G7 — Security review | `/security-review` on the diff plus a manual check of README §8 rules (no `format!` SQL, no `unwrap` in handlers, every route has an access check) | no open high findings |

## 2. Cutover runbook (the release)

1. **Announce** a maintenance window (expected ≤ 15 min).
2. **Snapshot:** `pg_dump` (full) + MinIO bucket versioning on, or `mc mirror` of `files/` if versioning is unavailable. Record image tags of the current deployment (the rollback set).
3. **Stop writers:** `docker compose stop anticloud-production anticloud-worker` (old web + TS worker). Jobs left in Redis stay queued (the contract is compatible, R9).
4. **Schema:** `anticloud-cli db baseline` then `anticloud-cli db migrate` (applies `0002+`, all additive, README §8).
5. **Cache:** `anticloud-cli cache flush --namespaces perm,filemeta,search,usage,folders,tags`. This never touches `session:`, `ratelimit:`, `job:`, `share:` or `metrics:`.
6. **Compose:** remove the `rust` profile gating; the web service loses its published port (Caddy owns `:3070`); `docker-entrypoint.sh` stops running `prisma migrate deploy`; add the one-shot `anticloud-migrate` service (`anticloud-cli db migrate`, `restart: "no"`) that `anticloud-api` depends on with `service_completed_successfully`.
7. **Deploy:** `docker compose up -d --build` → gateway, web, api, worker-rs, clamav, gotenberg.
8. **Smoke (scripted, 5 min):** `/readyz` 200; sign in (Better-Auth) → files list → upload 10 MiB → download with Range → share link open → SSE receives a notification → bulk ZIP job completes → `/api/metrics` with the bearer.
9. **Watch** for 30 min: error rate (`metrics:http_errors_total`), job failures, DLQ size, API logs at `warn+`.

## 3. Rollback (rehearsed once on staging before the release)

Trigger: any smoke step fails, or the 5xx rate stays above 1 % for 5 min.
1. `docker compose down` for gateway/api/worker-rs.
2. Restore the previous compose file and image tags; `docker compose up -d` (old web on `:3070` + TS worker).
3. `anticloud-cli cache flush` (same namespaces), because Rust-shaped cache entries must not reach TS.
4. **No DB restore needed:** migrations were additive and rows written by Rust use the same formats (README §5). The DB snapshot is restored only if data corruption is proven.
5. Jobs queued by Rust are drained by the TS worker (same contract).

## 4. Steps (agent actions)

### R13.1 — Parity harness (G4)
- `tests/parity/` recorder/replayer + masking rules + diff report.
- **Accept:** running it against two identical TS deployments reports 0 diffs (harness self-check).

### R13.2 — Run gates G1–G7 on staging
- **Accept:** all gates pass and their reports are attached to `TEST_RESULT.md`.

### R13.3 — Compose & entrypoint for the final topology
- Step 6 changes in `docker-compose.yml`, `docker-compose.local.yml`, `docker-compose.desktop.yml`, `docker-entrypoint.sh`, `deploy.sh` (guard satisfied), `.env*.example`.
- **Accept:** `docker compose config` shows `:3070` published only by `anticloud-gateway`; no Rust service publishes a port.

### R13.4 — Rollback rehearsal
- Execute §3 on staging after a full §2 run.
- **Accept:** the old stack serves traffic again within 10 min, with no data loss for rows created by Rust during the rehearsal.

### R13.5 — Production cutover
- The user executes §2 (the agent prepares the exact command list and checks the smoke results the user pastes back).
- **Accept:** smoke passes; 24 h without rollback triggers.
