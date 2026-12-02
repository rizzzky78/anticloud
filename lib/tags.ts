import { db } from "@/lib/db";
import { getJSON, setJSON } from "@/lib/cache";
import { redis, redisKey, NS } from "@/lib/redis";

/**
 * Tag autocomplete. Suggestions are ranked by how many files carry the tag
 * (counted in Postgres, so they never drift) and cached per prefix under an
 * epoch that every tag add/remove bumps.
 */
const EPOCH_KEY = redisKey(NS.tags, "epoch");
const SUGGEST_TTL_SECONDS = 5 * 60;

export async function suggestTags(prefix: string, limit: number): Promise<string[]> {
  const epoch = (await redis.get(EPOCH_KEY).catch(() => null)) ?? "0";
  const cacheKey = redisKey(NS.tags, "suggest", epoch, limit, prefix);
  const cached = await getJSON<string[]>(cacheKey).catch(() => null);
  if (cached) return cached;

  const rows = await db.tag.findMany({
    where: { value: { startsWith: prefix } },
    orderBy: [{ files: { _count: "desc" } }, { value: "asc" }],
    take: limit,
    select: { value: true },
  });
  // `_` is a LIKE wildcard and a legal tag character; keep true prefixes only.
  const values = rows.map((r) => r.value).filter((v) => v.startsWith(prefix));

  await setJSON(cacheKey, values, SUGGEST_TTL_SECONDS).catch(() => {});
  return values;
}

/** Invalidate every cached suggestion (call after a tag is added or removed). */
export async function bustTagSuggestions(): Promise<void> {
  await redis.incr(EPOCH_KEY).catch(() => {});
}
