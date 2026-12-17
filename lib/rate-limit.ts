import { randomUUID } from "node:crypto";
import { redis, redisKey, NS } from "@/lib/redis";

/**
 * Per-user limits for content writes. Uploads and replaces are counted in
 * SEPARATE buckets: a folder upload of a few hundred small files must not
 * leave the user unable to replace a file for the rest of the minute.
 */
export const UPLOAD_RATE_LIMIT = { max: 300, windowSeconds: 60 } as const;
export const REPLACE_RATE_LIMIT = { max: 20, windowSeconds: 60 } as const;

/**
 * Anonymous bearer-token routes (share links, permanent URLs), per client
 * address. Applied by proxy.ts, and by /api/s/[token]/upload itself since that
 * streaming route is excluded from the proxy.
 */
export const TOKEN_ROUTE_RATE_LIMIT = { max: 120, windowSeconds: 60 } as const;
export const tokenRouteRateKey = (ip: string) => `token-route:${ip}`;

export const uploadRateKey = (userId: string) => `upload:${userId}`;
export const replaceRateKey = (userId: string) => `replace:${userId}`;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetIn: number;
}

/**
 * Sliding-window rate limiter backed by a Redis sorted set.
 * Each request adds a unique member scored by timestamp; old members outside
 * the window are pruned atomically before counting.
 *
 * @param key       logical identifier (e.g. `upload:userId`)
 * @param max       maximum requests allowed in the window
 * @param windowSeconds  window duration in seconds
 */
export async function checkRateLimit(
  key: string,
  max: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const rKey = redisKey(NS.ratelimit, key);
  const now = Date.now();
  const windowStart = now - windowSeconds * 1000;
  const member = `${now}:${randomUUID()}`;

  const tx = redis.multi();
  tx.zremrangebyscore(rKey, "-inf", windowStart);
  tx.zadd(rKey, now, member);
  tx.zcard(rKey);
  tx.pexpire(rKey, windowSeconds * 2 * 1000);

  const results = await tx.exec();
  const count = (results?.[2]?.[1] as number) ?? 0;

  return {
    allowed: count <= max,
    remaining: Math.max(0, max - count),
    resetIn: windowSeconds,
  };
}

/**
 * Failure-only throttle for credential checks: `isThrottled` peeks without
 * counting, `recordFailure` counts one failed attempt. Keyed by the TARGET
 * (account, file, link) rather than the client, so rotating addresses does
 * not buy more guesses.
 */
export async function isThrottled(key: string, max: number, windowSeconds: number): Promise<boolean> {
  const rKey = redisKey(NS.ratelimit, key);
  await redis.zremrangebyscore(rKey, "-inf", Date.now() - windowSeconds * 1000);
  return (await redis.zcard(rKey)) >= max;
}

export async function recordFailure(key: string, windowSeconds: number): Promise<void> {
  const rKey = redisKey(NS.ratelimit, key);
  const now = Date.now();
  await redis.multi().zadd(rKey, now, `${now}:${randomUUID()}`).pexpire(rKey, windowSeconds * 1000).exec();
}
