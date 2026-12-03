import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { storage, BUCKET, ensureBucket } from "@/lib/storage";

/**
 * Wipes every row, Redis key and stored object so a test file starts from an
 * empty, real environment. Guarded by tests/setup/load-env.ts (test database
 * and bucket names only).
 */
export async function resetDatabase(): Promise<void> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename NOT LIKE '_prisma%'`;
  if (tables.length) {
    const list = tables.map((t) => `"public"."${t.tablename.replace(/"/g, '""')}"`).join(", ");
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  }
}

export async function resetRedis(): Promise<void> {
  await redis.flushdb();
}

export async function resetBucket(): Promise<void> {
  await ensureBucket();
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const stream = storage.listObjectsV2(BUCKET, "", true);
    stream.on("data", (obj) => obj.name && names.push(obj.name));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  for (let i = 0; i < names.length; i += 1000) {
    await storage.removeObjects(BUCKET, names.slice(i, i + 1000));
  }
}

/** Full reset: database, Redis and object storage. */
export async function resetState(): Promise<void> {
  await Promise.all([resetDatabase(), resetRedis(), resetBucket()]);
}
