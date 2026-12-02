import { db } from "@/lib/db";
import { accessibleFilesSql } from "@/lib/permissions";
import { getJSON, setJSON } from "@/lib/cache";
import { redis, redisKey, NS } from "@/lib/redis";

/**
 * Tag autocomplete. Suggestions come only from files the caller can read (a
 * tag on someone's private file is itself private), ranked by how many of
 * those files carry the tag, and cached per user + prefix under an epoch that
 * every tag add/remove bumps.
 * ponytail: a revoked share can keep its tags in suggestions for up to the
 * 5-minute TTL; bump the epoch on permission changes if that ever matters.
 */
const EPOCH_KEY = redisKey(NS.tags, "epoch");
const SUGGEST_TTL_SECONDS = 5 * 60;

export async function suggestTags(
  user: { id: string; role: string },
  prefix: string,
  limit: number,
): Promise<string[]> {
  const epoch = (await redis.get(EPOCH_KEY).catch(() => null)) ?? "0";
  const cacheKey = redisKey(NS.tags, "suggest", epoch, user.id, limit, prefix);
  const cached = await getJSON<string[]>(cacheKey).catch(() => null);
  if (cached) return cached;

  // starts_with is a literal prefix match (no LIKE wildcards).
  const rows = await db.$queryRaw<{ value: string }[]>`
    SELECT t.value
    FROM tag t
    JOIN file_tag ft ON ft."tagId" = t.id
    JOIN "file" f ON f.id = ft."fileId"
    WHERE starts_with(t.value, ${prefix}) AND ${accessibleFilesSql(user)}
    GROUP BY t.value
    ORDER BY count(*) DESC, t.value ASC
    LIMIT ${limit}
  `;
  const values = rows.map((r) => r.value);

  await setJSON(cacheKey, values, SUGGEST_TTL_SECONDS).catch(() => {});
  return values;
}

/** Invalidate every cached suggestion (call after a tag is added or removed). */
export async function bustTagSuggestions(): Promise<void> {
  await redis.incr(EPOCH_KEY).catch(() => {});
}
