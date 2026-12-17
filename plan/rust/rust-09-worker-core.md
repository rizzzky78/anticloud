# R9 — Worker Core: Queue, Scheduler, Maintenance

**Goal:** `anticloud-worker` replaces `worker.ts` + `lib/jobs.ts` + `lib/maintenance.ts` while staying **wire-compatible with the existing queue**. Jobs queued by TS before cutover are drained by Rust after cutover, and the reverse holds during a rollback.

**Depends on:** R4 **Unlocks:** R10

## 1. Queue contract (unchanged)

| Item | Value |
|------|-------|
| Durable record | `job` row; `status` `PENDING → RUNNING → COMPLETED` or `FAILED` (retry) `→ DEAD_LETTER`; `attempts`, `maxAttempts` (default 3), `error` (≤ 2000 chars), `result` JSON, `startedAt`, `completedAt` |
| Lanes | `default`: `job:queue` / `job:processing` / `job:delayed`; `scan` (`VIRUS_SCAN` only): `job:scan:queue` / `job:scan:processing` / `job:scan:delayed` |
| Enqueue | insert the row, then `RPUSH lane.queue id`. A failed push is logged, not raised (the row is the truth) |
| Claim | dedicated connection `BLMOVE queue processing LEFT RIGHT 5`, then `UPDATE job SET status='RUNNING', "startedAt"=now() WHERE id=$1 AND status IN ('PENDING','FAILED')`; only `rows_affected == 1` runs it |
| Finish | complete → `COMPLETED` + `result`; fail → `attempts+1` in SQL, `FAILED`, or `DEAD_LETTER` when exhausted, else `ZADD delayed (now + backoff) id`; always `LREM processing 1 id`; `INCR metrics:job_failures_total` on failure |
| Backoff | `min(15 min, 15 s × 2^(attempts-1))` |
| Payloads | `COMPRESSION {fileId}`, `BULK_ARCHIVE {fileIds, userId}`, `THUMBNAIL {fileId}`, `DRIVE_SYNC DriveJobPayload`, `VIRUS_SCAN {objectKey}`, `TTL_EXPIRY {}`: serde types with `#[serde(rename_all = "camelCase")]`, `deny_unknown_fields` off (forward-compatible) |

## 2. Runtime design

```
main
 ├─ recover_abandoned()                       once at boot (processing lists → queue; RUNNING older than 30 min → fail)
 ├─ scheduler tasks (tokio::time::interval, MissedTickBehavior::Delay)
 │    ├─ promote_due        every 5 s    (ZRANGEBYSCORE … LIMIT 0 100; ZREM==1 wins → RPUSH)
 │    ├─ requeue_stranded   every 5 min  (PENDING/FAILED untouched > 20 min; touch updatedAt; RPUSH)
 │    └─ maintenance        30 s after boot, then every 15 min (under the Redis lock, §3)
 ├─ lane "default": 1 consumer      (same as TS; configurable WORKER_DEFAULT_CONCURRENCY, default 1)
 └─ lane "scan":    CLAMAV_SCAN_CONCURRENCY consumers
```

- Each consumer is a task with its **own** Redis connection (blocking command). Handlers run in the consumer task. CPU-heavy work (image resize, zip CRC) goes to `spawn_blocking`.
- **Graceful shutdown:** on SIGTERM the consumers stop claiming. In-flight jobs get `SHUTDOWN_GRACE_SECONDS` to finish. Unfinished ids stay in `processing` and are recovered on the next boot, which is the same crash-recovery path as today, now also used for deploys.
- **Panics** inside a handler are caught (`tokio::task::JoinHandle` result / `catch_unwind` around the future via `FutureExt::catch_unwind`) and treated as a failure with message `"Job handler panicked"`. They never kill the consumer loop.
- Dispatcher: `match job.job_type { … }` → handler functions in R10/R11. An unknown type → `fail("Unknown job type")`.

## 3. Maintenance (`core::maintenance`)

Port of `lib/maintenance.ts` with the same report shape `{ ran, expired, purged, archivesRemoved, orphansRemoved }` and the same lock semantics:

| Task | TS | Behaviour |
|------|----|-----------|
| `expire_files` | `expireFiles` | TTL-expired files → soft delete / notify, as TS |
| `cleanup_shares` | `cleanupShares` | expired grants, links |
| `purge_trash` | `purgeTrash` | soft-deleted older than `TRASH_RETENTION_MS` → `core::files::hard_delete` (R5.4) |
| `cleanup_archives` | `cleanupArchives` | old `archives/` objects + job results |
| `sweep_orphan_objects` | `sweepOrphanObjects` | objects with no row (and stale multipart uploads, R4) |

Lock: `SET maintenance:lock <uuid> NX PX <ttl>`, released with a compare-and-delete Lua script (same key name as TS so a mixed rollback never runs two passes).

## 4. Steps (agent actions)

### R9.1 — Queue library (`core::jobs`)
- `enqueue`, `complete`, `fail`, `retry`, `promote_due`, `recover_abandoned`, `requeue_stranded`, `claim`, `queue_depth` per §1.
- **Accept:** `#[sqlx::test]` + Redis integration tests: a job enqueued by **TS** `enqueueJob` is claimed by Rust; double-queued ids run once; failure 3× → `DEAD_LETTER` with delays of 15 s and 30 s in the zset; `retry` resets attempts and requeues on the right lane.

### R9.2 — Consumer & scheduler binary
- §2 in `anticloud-worker`, plus new env `WORKER_DEFAULT_CONCURRENCY` (default 1).
- **Accept:** SIGTERM during a 60 s fake job with a 5 s grace leaves the id in `processing`, and the next boot recovers and reruns it; a panicking handler marks the job failed and the loop continues.

### R9.3 — Maintenance
- §3, wired to the scheduler and to `GET /api/cron/expire` (R8.4) and `TTL_EXPIRY` jobs.
- **Accept:** two worker processes started together run exactly one maintenance pass per interval (lock); report numbers equal TS's for the same seeded fixture.

## 5. Risks & ceilings

- **Mixed workers during a rollback:** the contract is identical, so a TS worker and a Rust worker may briefly drain the same lanes. That is safe because claiming is guarded by the conditional `UPDATE`.
- **Default lane concurrency 1** (parity). Raise `WORKER_DEFAULT_CONCURRENCY` once thumbnail backlogs matter. Handlers are independent per job.
