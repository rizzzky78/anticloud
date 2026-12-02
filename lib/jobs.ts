import { db } from './db';
import { redis, redisKey, NS } from './redis';
import { JobType, Job, Prisma } from '@prisma/client';

/** Ready-to-run job ids (FIFO). */
const JOB_QUEUE_KEY = redisKey(NS.job, 'queue');
/** Ids a worker has claimed and is currently processing. */
const JOB_PROCESSING_KEY = redisKey(NS.job, 'processing');
/** Failed jobs waiting for their backoff delay; score = due time (ms). */
const JOB_DELAYED_KEY = redisKey(NS.job, 'delayed');

const BASE_BACKOFF_MS = 15_000;
const MAX_BACKOFF_MS = 15 * 60_000;
/** A RUNNING job untouched for this long is considered abandoned by a dead worker. */
const STALE_RUNNING_MS = 30 * 60_000;
/**
 * A PENDING/FAILED job whose row hasn't changed for this long probably lost its
 * Redis entry (push failed, Redis flushed). Longer than the max backoff so
 * jobs legitimately waiting in the delayed set are left alone.
 */
const STRANDED_MS = MAX_BACKOFF_MS + 5 * 60_000;

export type EnqueueOptions = {
  type: JobType;
  payload: Prisma.InputJsonValue;
  maxAttempts?: number;
};

/**
 * Enqueue a new background job.
 */
export async function enqueueJob({ type, payload, maxAttempts = 3 }: EnqueueOptions): Promise<Job> {
  const job = await db.job.create({
    data: {
      type,
      payload: payload ?? {},
      maxAttempts,
      status: "PENDING",
    },
  });

  // The row is the durable record; if this push fails the job is picked up
  // later by requeueStrandedJobs instead of failing the caller's request.
  await redis.rpush(JOB_QUEUE_KEY, job.id).catch((err) =>
    console.error(`[jobs] Failed to queue job ${job.id}; it will be re-queued:`, err),
  );
  return job;
}

/**
 * Get job status by ID.
 */
export async function getJobStatus(jobId: string): Promise<Job | null> {
  return db.job.findUnique({ where: { id: jobId } });
}

/**
 * Mark a job as completed successfully.
 */
export async function completeJob(jobId: string, result?: Prisma.InputJsonValue): Promise<void> {
  await db.job.update({
    where: { id: jobId },
    data: { status: "COMPLETED", completedAt: new Date(), result: result ?? {} },
  });
}

function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
}

/**
 * Mark a job as failed. Retries are scheduled with exponential backoff via the
 * delayed set; once attempts are exhausted the job lands in the dead-letter state.
 */
export async function failJob(jobId: string, errorMsg: string): Promise<void> {
  await redis.incr("metrics:job_failures_total").catch(() => {});

  // Increment in SQL so concurrent failure reports can't lose an attempt.
  const job = await db.job
    .update({
      where: { id: jobId },
      data: { attempts: { increment: 1 }, error: errorMsg.slice(0, 2000), status: "FAILED" },
      select: { attempts: true, maxAttempts: true },
    })
    .catch(() => null);
  if (!job) return;

  const newAttempts = job.attempts;
  const isDeadLetter = newAttempts >= job.maxAttempts;
  if (isDeadLetter) {
    await db.job.update({ where: { id: jobId }, data: { status: "DEAD_LETTER" } });
  }

  if (!isDeadLetter) {
    await redis.zadd(JOB_DELAYED_KEY, Date.now() + backoffMs(newAttempts), jobId);
  }
}

/**
 * Re-queue a dead-lettered or failed job for another round of attempts.
 * Used by the superadmin jobs console.
 */
export async function retryJob(jobId: string): Promise<void> {
  await db.job.update({
    where: { id: jobId },
    data: { status: "PENDING", attempts: 0, error: null },
  });
  await redis.zrem(JOB_DELAYED_KEY, jobId);
  await redis.rpush(JOB_QUEUE_KEY, jobId);
}

/** Move delayed jobs whose backoff has elapsed back onto the ready queue. */
export async function promoteDueJobs(): Promise<number> {
  const due = await redis.zrangebyscore(JOB_DELAYED_KEY, 0, Date.now(), 'LIMIT', 0, 100);
  let moved = 0;
  for (const id of due) {
    // ZREM returns 1 only for the caller that actually removed it — safe with
    // several workers racing on the same set.
    if ((await redis.zrem(JOB_DELAYED_KEY, id)) === 1) {
      await redis.rpush(JOB_QUEUE_KEY, id);
      moved++;
    }
  }
  return moved;
}

/**
 * Recover jobs abandoned by a crashed worker: ids left in the processing list,
 * and RUNNING rows that have not finished within the stale window, are reset
 * to PENDING and re-queued. Call once on worker boot (single worker) or under
 * the maintenance lock.
 */
export async function recoverAbandonedJobs(): Promise<number> {
  let recovered = 0;

  // Drain the processing list left over from a previous worker process.
  for (;;) {
    const id = await redis.lmove(JOB_PROCESSING_KEY, JOB_QUEUE_KEY, 'LEFT', 'RIGHT');
    if (!id) break;
    await db.job.updateMany({
      where: { id, status: "RUNNING" },
      data: { status: "PENDING" },
    });
    recovered++;
  }

  const stale = await db.job.findMany({
    where: { status: "RUNNING", startedAt: { lt: new Date(Date.now() - STALE_RUNNING_MS) } },
    select: { id: true },
  });
  for (const { id } of stale) {
    await failJob(id, "Job abandoned by worker (timed out)");
    recovered++;
  }

  return recovered;
}

/**
 * Re-queue PENDING/FAILED jobs whose queue entry was lost. Safe to run
 * repeatedly and concurrently: a duplicate queue entry is harmless because
 * `claimJob` lets only one consumer run a job. Touches `updatedAt` so each
 * stranded job is re-pushed at most once per window.
 */
export async function requeueStrandedJobs(): Promise<number> {
  const cutoff = new Date(Date.now() - STRANDED_MS);
  const stranded = await db.job.findMany({
    where: { status: { in: ["PENDING", "FAILED"] }, updatedAt: { lt: cutoff } },
    select: { id: true },
    take: 500,
  });
  if (stranded.length === 0) return 0;
  const ids = stranded.map((j) => j.id);
  await db.job.updateMany({ where: { id: { in: ids } }, data: { updatedAt: new Date() } });
  await redis.rpush(JOB_QUEUE_KEY, ...ids);
  return ids.length;
}

/**
 * Atomically move a job from PENDING/FAILED to RUNNING. Returns the job only
 * for the one caller that won the claim, so a job queued twice (re-queue,
 * retry racing a promotion) still runs once.
 */
async function claimJob(jobId: string): Promise<Job | null> {
  const { count } = await db.job.updateMany({
    where: { id: jobId, status: { in: ["PENDING", "FAILED"] } },
    data: { status: "RUNNING", startedAt: new Date() },
  });
  return count === 1 ? db.job.findUnique({ where: { id: jobId } }) : null;
}

/** Number of jobs waiting in the ready queue (for metrics). */
export async function queueDepth(): Promise<number> {
  return redis.llen(JOB_QUEUE_KEY);
}

/**
 * Consume loop for a worker. Jobs are claimed with BLMOVE into a processing
 * list so a crash mid-job leaves a recoverable trace instead of losing it.
 *
 * Uses a dedicated connection because blocking commands would stall every
 * other command sharing the client.
 */
export async function consumeJobs(handler: (job: Job) => Promise<Prisma.InputJsonValue | void>) {
  console.log("Worker started. Listening for jobs...");
  const blocking = redis.duplicate();

  while (true) {
    try {
      const jobId = await blocking.blmove(JOB_QUEUE_KEY, JOB_PROCESSING_KEY, 'LEFT', 'RIGHT', 5);
      if (!jobId) continue;

      try {
        const job = await claimJob(jobId);
        if (!job) continue; // Missing, already running, or already finished.

        try {
          const handlerResult = await handler(job);
          await completeJob(job.id, handlerResult ?? {});
        } catch (err) {
          console.error(`Job ${job.id} failed:`, err);
          await failJob(job.id, err instanceof Error ? err.message : "Unknown error");
        }
      } finally {
        await redis.lrem(JOB_PROCESSING_KEY, 1, jobId);
      }
    } catch (err) {
      console.error("Worker loop error:", err);
      await new Promise(res => setTimeout(res, 5000)); // Sleep before retrying loop
    }
  }
}
