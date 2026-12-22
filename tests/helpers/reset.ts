import { db } from "@/lib/db";
import { redis } from "@/lib/redis";

/**
 * Wipes every row and Redis key so a test file starts from an empty, real
 * environment. The migration ledger stays, or the next `anticloud-cli db migrate` would replay
 * every migration on the existing schema. Guarded by tests/setup/load-env.ts (test database names only).
 */
export async function resetDatabase(): Promise<void> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', '_sqlx_migrations')`;
  if (tables.length) {
    const list = tables.map((t) => `"public"."${t.tablename.replace(/"/g, '""')}"`).join(", ");
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
  }
}

export async function resetRedis(): Promise<void> {
  await redis.flushdb();
}

/**
 * Full reset: database and Redis.
 *
 * ponytail: stored objects are left in the test bucket. Keys are unique per upload and the
 * truncated tables no longer point at them, so they are invisible to the next test. The
 * bucket is the Rust API's (it creates it at boot); wipe it with `mc rm --recursive` if it
 * grows.
 */
export async function resetState(): Promise<void> {
  await Promise.all([resetDatabase(), resetRedis()]);
}
