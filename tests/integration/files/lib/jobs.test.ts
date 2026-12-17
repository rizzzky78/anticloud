import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import {
  completeJob,
  enqueueJob,
  failJob,
  getJobStatus,
  promoteDueJobs,
  queueDepth,
  recoverAbandonedJobs,
  requeueStrandedJobs,
  retryJob,
} from "@/lib/jobs";

const QUEUE = "job:queue";
const PROCESSING = "job:processing";
const DELAYED = "job:delayed";
const SCAN_QUEUE = "job:scan:queue";
const SCAN_PROCESSING = "job:scan:processing";
const SCAN_DELAYED = "job:scan:delayed";

/**
 * The worker loop (`consumeJobs`) blocks forever, so these tests drive the
 * same queue primitives it uses directly against the real Redis + Postgres.
 */
describe("lib/jobs", () => {
  beforeEach(async () => {
    await redis.del(QUEUE, PROCESSING, DELAYED, SCAN_QUEUE, SCAN_PROCESSING, SCAN_DELAYED);
    await db.job.deleteMany();
  });

  it("routes virus scans through their own lane end to end", async () => {
    const other = await enqueueJob({ type: "COMPRESSION", payload: {} });
    const scan = await enqueueJob({ type: "VIRUS_SCAN", payload: { objectKey: "k" } });
    expect(await redis.lrange(QUEUE, 0, -1)).toEqual([other.id]);
    expect(await redis.lrange(SCAN_QUEUE, 0, -1)).toEqual([scan.id]);
    expect(await queueDepth()).toBe(2);

    await redis.del(SCAN_QUEUE);
    await failJob(scan.id, "clamd down");
    expect(await redis.zscore(SCAN_DELAYED, scan.id)).not.toBeNull();
    expect(await redis.zscore(DELAYED, scan.id)).toBeNull();

    await redis.zadd(SCAN_DELAYED, Date.now() - 1, scan.id);
    expect(await promoteDueJobs()).toBe(1);
    expect(await redis.lrange(SCAN_QUEUE, 0, -1)).toEqual([scan.id]);

    await redis.del(SCAN_QUEUE);
    await retryJob(scan.id);
    expect(await redis.lrange(SCAN_QUEUE, 0, -1)).toEqual([scan.id]);

    await redis.del(SCAN_QUEUE);
    await redis.rpush(SCAN_PROCESSING, scan.id);
    await db.job.update({ where: { id: scan.id }, data: { status: "RUNNING" } });
    expect(await recoverAbandonedJobs()).toBe(1);
    expect(await redis.lrange(SCAN_QUEUE, 0, -1)).toEqual([scan.id]);
    expect(await redis.lrange(QUEUE, 0, -1)).toEqual([other.id]);
  });

  it("enqueueJob persists a PENDING row and pushes it onto the ready queue (FIFO)", async () => {
    const a = await enqueueJob({ type: "COMPRESSION", payload: { fileId: "f1" } });
    const b = await enqueueJob({ type: "THUMBNAIL", payload: { fileId: "f2" }, maxAttempts: 2 });
    expect(a).toMatchObject({ status: "PENDING", attempts: 0, maxAttempts: 3, payload: { fileId: "f1" } });
    expect(b.maxAttempts).toBe(2);
    expect(await redis.lrange(QUEUE, 0, -1)).toEqual([a.id, b.id]);
    expect(await queueDepth()).toBe(2);
    expect((await getJobStatus(a.id))?.type).toBe("COMPRESSION");
    expect(await getJobStatus("missing")).toBeNull();
  });

  it("completeJob stores the result", async () => {
    const job = await enqueueJob({ type: "THUMBNAIL", payload: {} });
    await completeJob(job.id, { thumbnailKey: "k" });
    expect(await getJobStatus(job.id)).toMatchObject({ status: "COMPLETED", result: { thumbnailKey: "k" } });
    const bare = await enqueueJob({ type: "THUMBNAIL", payload: {} });
    await completeJob(bare.id);
    const done = await getJobStatus(bare.id);
    expect(done?.result).toEqual({});
    expect(done?.completedAt).toBeInstanceOf(Date);
  });

  it("failJob schedules exponential backoff, then dead-letters after maxAttempts", async () => {
    const job = await enqueueJob({ type: "COMPRESSION", payload: {}, maxAttempts: 3 });
    const failures = Number((await redis.get("metrics:job_failures_total")) ?? 0);

    let t = Date.now();
    await failJob(job.id, "first");
    expect(await getJobStatus(job.id)).toMatchObject({ status: "FAILED", attempts: 1, error: "first" });
    let due = Number(await redis.zscore(DELAYED, job.id));
    expect(due - t).toBeGreaterThanOrEqual(15_000 - 50);
    expect(due - t).toBeLessThan(16_000);

    t = Date.now();
    await failJob(job.id, "second");
    due = Number(await redis.zscore(DELAYED, job.id));
    expect(due - t).toBeGreaterThanOrEqual(30_000 - 50);
    expect(due - t).toBeLessThan(31_000);

    await redis.zrem(DELAYED, job.id);
    await failJob(job.id, "x".repeat(3000));
    const dead = await getJobStatus(job.id);
    expect(dead).toMatchObject({ status: "DEAD_LETTER", attempts: 3 });
    expect(dead?.error).toHaveLength(2000);
    expect(await redis.zscore(DELAYED, job.id)).toBeNull();
    expect(Number(await redis.get("metrics:job_failures_total"))).toBe(failures + 3);
  });

  it("backoff is capped at 15 minutes", async () => {
    const job = await enqueueJob({ type: "COMPRESSION", payload: {}, maxAttempts: 50 });
    await db.job.update({ where: { id: job.id }, data: { attempts: 20 } });
    const t = Date.now();
    await failJob(job.id, "again");
    const due = Number(await redis.zscore(DELAYED, job.id));
    expect(due - t).toBeGreaterThanOrEqual(15 * 60_000 - 50);
    expect(due - t).toBeLessThan(15 * 60_000 + 1000);
  });

  it("failJob on an unknown job is a no-op", async () => {
    await expect(failJob("missing", "err")).resolves.toBeUndefined();
    expect(await redis.zcard(DELAYED)).toBe(0);
  });

  it("promoteDueJobs moves only elapsed delays back onto the queue", async () => {
    await redis.zadd(DELAYED, Date.now() - 1000, "due-1", Date.now() - 10, "due-2", Date.now() + 60_000, "later");
    expect(await promoteDueJobs()).toBe(2);
    expect(await redis.lrange(QUEUE, 0, -1)).toEqual(["due-1", "due-2"]);
    expect(await redis.zrange(DELAYED, 0, -1)).toEqual(["later"]);
    expect(await promoteDueJobs()).toBe(0);
  });

  it("retryJob resets a dead job and re-queues it", async () => {
    const job = await enqueueJob({ type: "BULK_ARCHIVE", payload: {}, maxAttempts: 1 });
    await redis.del(QUEUE);
    await failJob(job.id, "boom");
    await redis.zadd(DELAYED, Date.now() + 1000, job.id);

    await retryJob(job.id);
    expect(await getJobStatus(job.id)).toMatchObject({ status: "PENDING", attempts: 0, error: null });
    expect(await redis.zscore(DELAYED, job.id)).toBeNull();
    expect(await redis.lrange(QUEUE, 0, -1)).toEqual([job.id]);
  });

  it("recoverAbandonedJobs drains the processing list and fails stale RUNNING jobs", async () => {
    const crashed = await enqueueJob({ type: "COMPRESSION", payload: {} });
    const stale = await enqueueJob({ type: "COMPRESSION", payload: {} });
    const fresh = await enqueueJob({ type: "COMPRESSION", payload: {} });
    await redis.del(QUEUE);
    await db.job.update({ where: { id: crashed.id }, data: { status: "RUNNING", startedAt: new Date() } });
    await db.job.update({ where: { id: stale.id }, data: { status: "RUNNING", startedAt: new Date(Date.now() - 31 * 60_000) } });
    await db.job.update({ where: { id: fresh.id }, data: { status: "RUNNING", startedAt: new Date(Date.now() - 60_000) } });
    await redis.rpush(PROCESSING, crashed.id);

    expect(await recoverAbandonedJobs()).toBe(2);
    expect(await redis.llen(PROCESSING)).toBe(0);
    expect(await redis.lrange(QUEUE, 0, -1)).toEqual([crashed.id]);
    expect((await getJobStatus(crashed.id))?.status).toBe("PENDING");
    expect(await getJobStatus(stale.id)).toMatchObject({ status: "FAILED", attempts: 1, error: "Job abandoned by worker (timed out)" });
    expect(await redis.zscore(DELAYED, stale.id)).not.toBeNull();
    expect((await getJobStatus(fresh.id))?.status).toBe("RUNNING");
  });

  it("requeueStrandedJobs re-pushes old PENDING/FAILED rows once per window", async () => {
    const old = await enqueueJob({ type: "THUMBNAIL", payload: {} });
    const oldFailed = await enqueueJob({ type: "THUMBNAIL", payload: {} });
    const recent = await enqueueJob({ type: "THUMBNAIL", payload: {} });
    const done = await enqueueJob({ type: "THUMBNAIL", payload: {} });
    await redis.del(QUEUE);
    const longAgo = new Date(Date.now() - 21 * 60_000);
    // updatedAt is @updatedAt: set it with raw SQL so Prisma does not overwrite it.
    await db.$executeRaw`UPDATE job SET "updatedAt" = ${longAgo} WHERE id IN (${old.id}, ${oldFailed.id}, ${done.id})`;
    await db.$executeRaw`UPDATE job SET status = 'FAILED' WHERE id = ${oldFailed.id}`;
    await db.$executeRaw`UPDATE job SET status = 'COMPLETED' WHERE id = ${done.id}`;
    await db.$executeRaw`UPDATE job SET "updatedAt" = ${longAgo} WHERE id IN (${oldFailed.id}, ${done.id})`;

    expect(await requeueStrandedJobs()).toBe(2);
    expect((await redis.lrange(QUEUE, 0, -1)).sort()).toEqual([old.id, oldFailed.id].sort());
    expect(await redis.lrange(QUEUE, 0, -1)).not.toContain(recent.id);
    // updatedAt was touched, so a second pass finds nothing.
    expect(await requeueStrandedJobs()).toBe(0);
  });
});
