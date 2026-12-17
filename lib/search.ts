import { Prisma } from '@prisma/client';
import { db } from './db';
import { redis } from './redis';
import { getJSON, setJSON } from './cache';
import { accessibleFilesSql } from './permissions';
import { FileMetaRecord } from './file-meta';
import { scanBlock, type ScanBlock } from './scan';
import crypto from 'crypto';

export type SearchFilters = {
  tags?: string[];
  dateRange?: { start?: string; end?: string };
  uploaderId?: string;
  mimeType?: string;
};

/**
 * Search result row. Storage internals (`objectKey`) and capability tokens
 * (`permanentUrlToken`) are deliberately excluded — results reach every
 * viewer, not only file managers.
 */
export type SearchResult = Omit<
  FileMetaRecord,
  'objectKey' | 'permanentUrlToken' | 'contentUploadedById' | 'scanSignature' | 'scannedAt' | 'scanEngine'
> & {
  owner: { id: string; name: string; username: string | null } | null;
  tags: string[];
  /** A worker-rendered preview exists for the current content (plan/phase-26). */
  hasThumbnail: boolean;
  /** Whether the antivirus gate withholds the bytes from this viewer (lib/scan.ts). */
  contentBlocked: ScanBlock;
};

/** Search filters from the `/search` URL params (shared by the page and the paging API). */
export function parseSearchFilters(params: {
  tags?: string | null;
  uploaderId?: string | null;
  mimeType?: string | null;
  start?: string | null;
  end?: string | null;
}): SearchFilters {
  const filters: SearchFilters = {};
  const tags = (params.tags ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (tags.length) filters.tags = tags.slice(0, 20);
  if (params.uploaderId) filters.uploaderId = params.uploaderId;
  if (params.mimeType && params.mimeType !== 'all') filters.mimeType = params.mimeType;
  const start = params.start && !Number.isNaN(Date.parse(params.start)) ? params.start : undefined;
  const end = params.end && !Number.isNaN(Date.parse(params.end)) ? params.end : undefined;
  if (start || end) filters.dateRange = { start, end };
  return filters;
}

const SEARCH_EPOCH_KEY = 'search:epoch';
const SEARCH_TTL_SECONDS = 300;
const SEARCH_LIMIT = 50;

/**
 * Update the searchVector for a given file.
 * This should be called whenever a file, its tags, notes, or mentions are modified.
 */
export async function updateSearchVector(fileId: string): Promise<void> {
  await db.$executeRaw`
    UPDATE "file"
    SET "searchVector" =
      setweight(to_tsvector('english', coalesce("displayName", '')), 'A') ||
      setweight(to_tsvector('english', coalesce((
        SELECT string_agg(t.value, ' ') 
        FROM file_tag ft 
        JOIN tag t ON ft."tagId" = t.id 
        WHERE ft."fileId" = file.id
      ), '')), 'B') ||
      setweight(to_tsvector('english', coalesce((
        SELECT string_agg(u.username, ' ')
        FROM file_mention fm 
        JOIN "user" u ON fm."mentionedUserId" = u.id 
        WHERE fm."fileId" = file.id
      ), '')), 'C') ||
      setweight(to_tsvector('english', coalesce((
        SELECT body 
        FROM file_note fn 
        WHERE fn."fileId" = file.id 
        ORDER BY version DESC 
        LIMIT 1
      ), '')), 'D')
    WHERE id = ${fileId};
  `;
}

/**
 * Current invalidation epoch. Bumped by every write that can change what a
 * user may see (uploads, moves, deletes, shares…), so other per-user caches of
 * visibility-derived data (e.g. folder lists) key on it too.
 */
export async function currentSearchEpoch(): Promise<string> {
  return (await redis.get(SEARCH_EPOCH_KEY)) ?? '0';
}

/**
 * Invalidate cached search results for everyone.
 *
 * Search results depend on other users' files and permissions, so per-user
 * invalidation leaves other users with stale results. Instead every cache key
 * embeds a global epoch; bumping it orphans all entries (they expire by TTL).
 * The `userId` argument is kept for call-site readability.
 */
export async function invalidateUserSearchCache(_userId?: string): Promise<void> {
  await redis.incr(SEARCH_EPOCH_KEY);
}

export interface SearchPage {
  results: SearchResult[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

/** Keyset position: rank (text search only), createdAt, id. */
type SearchCursor = { r: number | null; c: string; id: string };

function encodeSearchCursor(c: SearchCursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decodeSearchCursor(raw: string | null | undefined, ranked: boolean): SearchCursor | null {
  if (!raw || raw.length > 1024) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as SearchCursor;
    if (typeof c.id !== 'string' || typeof c.c !== 'string' || Number.isNaN(Date.parse(c.c))) return null;
    if (ranked !== (typeof c.r === 'number' && Number.isFinite(c.r))) return null;
    return c;
  } catch {
    return null;
  }
}

/**
 * Search files with full-text search, scoped by the central permission
 * predicate (`accessibleFilesSql`) and composed with optional filters.
 * Results are keyset-paginated on (rank, createdAt, id).
 */
export async function searchFiles(
  user: { id: string; role: string },
  query: string,
  filters: SearchFilters = {},
  options: { cursor?: string | null } = {},
): Promise<SearchPage> {
  const epoch = await currentSearchEpoch();
  const queryHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ query, filters, role: user.role, cursor: options.cursor ?? null }))
    .digest('hex');
  const cacheKey = `search:${user.id}:${epoch}:${queryHash}`;
  const cached = await getJSON<SearchPage>(cacheKey);
  if (cached) return cached;

  const rawQuery = query.trim();
  const terms = rawQuery
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => t.replace(/^[#@]+/, '')) // drop tag/mention sigils
    .map((t) => t.replace(/[^\p{L}\p{N}_]+/gu, '')) // strip tsquery operators
    .filter(Boolean);
  const tsQuery = terms.map((t) => `${t}:*`).join(' & ');
  const ilikePattern = `%${rawQuery.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const ranked = !!(rawQuery && tsQuery);

  const conditions: Prisma.Sql[] = [accessibleFilesSql(user)];

  if (rawQuery) {
    conditions.push(
      tsQuery
        ? Prisma.sql`(f."searchVector" @@ to_tsquery('english', ${tsQuery}) OR f."displayName" ILIKE ${ilikePattern})`
        : Prisma.sql`f."displayName" ILIKE ${ilikePattern}`,
    );
  }
  if (filters.uploaderId) conditions.push(Prisma.sql`f."ownerId" = ${filters.uploaderId}`);
  if (filters.mimeType) conditions.push(Prisma.sql`f."mimeType" = ${filters.mimeType}`);
  if (filters.dateRange?.start) {
    conditions.push(Prisma.sql`f."createdAt" >= ${new Date(filters.dateRange.start)}`);
  }
  if (filters.dateRange?.end) {
    conditions.push(Prisma.sql`f."createdAt" <= ${new Date(filters.dateRange.end)}`);
  }
  for (const tag of filters.tags ?? []) {
    conditions.push(Prisma.sql`EXISTS (
      SELECT 1 FROM file_tag ft JOIN tag t ON ft."tagId" = t.id
      WHERE ft."fileId" = f.id AND t.value = ${tag}
    )`);
  }

  const rank = ranked
    ? Prisma.sql`ts_rank(f."searchVector", to_tsquery('english', ${tsQuery}))`
    : Prisma.sql`NULL::real`;
  const cursor = decodeSearchCursor(options.cursor, ranked);
  if (cursor) {
    const at = Prisma.sql`(${cursor.c}::timestamptz AT TIME ZONE 'UTC')`;
    conditions.push(
      ranked
        ? Prisma.sql`(${rank}, f."createdAt", f.id) < (${String(cursor.r)}::real, ${at}, ${cursor.id})`
        : Prisma.sql`(f."createdAt", f.id) < (${at}, ${cursor.id})`,
    );
  }
  const orderBy = ranked
    ? Prisma.sql`ORDER BY rank DESC, f."createdAt" DESC, f.id DESC`
    : Prisma.sql`ORDER BY f."createdAt" DESC, f.id DESC`;

  // One extra row tells us whether another page exists.
  const matches = await db.$queryRaw<{ id: string; rank: number | null; created_at: Date }[]>`
    SELECT f.id, ${rank} AS rank, f."createdAt" AS created_at FROM "file" f
    WHERE ${Prisma.join(conditions, ' AND ')}
    ${orderBy}
    LIMIT ${SEARCH_LIMIT + 1}
  `;
  const page = matches.slice(0, SEARCH_LIMIT);
  const last = page[page.length - 1];
  const nextCursor =
    matches.length > SEARCH_LIMIT && last
      ? encodeSearchCursor({
          r: ranked ? Number(last.rank) : null,
          c: last.created_at.toISOString(),
          id: last.id,
        })
      : null;
  const matchingIds = page.map((r) => r.id);

  if (matchingIds.length === 0) {
    const empty: SearchPage = { results: [], nextCursor: null };
    await setJSON(cacheKey, empty, SEARCH_TTL_SECONDS);
    return empty;
  }

  // Only the columns a result row shows; storage keys and tokens stay server-side.
  const rawFiles = await db.file.findMany({
    where: { id: { in: matchingIds } },
    select: {
      id: true,
      ownerId: true,
      displayName: true,
      mimeType: true,
      size: true,
      version: true,
      contentUpdatedAt: true,
      thumbnailKey: true,
      scanStatus: true,
      contentUploadedById: true,
      visibility: true,
      folderPath: true,
      guestAccess: true,
      isReadOnly: true,
      isMentionRestricted: true,
      accessPasswordHash: true,
      expiresAt: true,
      deletedAt: true,
      createdAt: true,
      updatedAt: true,
      owner: { select: { id: true, name: true, username: true } },
      tags: { select: { tag: { select: { value: true } } } },
    },
  });
  const position = new Map(matchingIds.map((id, i) => [id, i]));
  rawFiles.sort((a, b) => position.get(a.id)! - position.get(b.id)!);

  const results: SearchResult[] = rawFiles.map((file) => ({
    id: file.id,
    ownerId: file.ownerId,
    displayName: file.displayName,
    mimeType: file.mimeType,
    size: file.size.toString(),
    version: file.version,
    contentUpdatedAt: file.contentUpdatedAt.toISOString(),
    hasThumbnail: file.thumbnailKey !== null,
    scanStatus: file.scanStatus,
    contentBlocked: scanBlock(
      { scanStatus: file.scanStatus, uploaderId: file.contentUploadedById ?? file.ownerId },
      user.id,
    ),
    owner: file.owner,
    tags: file.tags.map((ft) => ft.tag.value),
    visibility: file.visibility,
    folderPath: file.folderPath,
    guestAccess: file.guestAccess,
    isReadOnly: file.isReadOnly,
    isMentionRestricted: file.isMentionRestricted,
    hasPassword: !!file.accessPasswordHash,
    expiresAt: file.expiresAt ? file.expiresAt.toISOString() : null,
    deletedAt: file.deletedAt ? file.deletedAt.toISOString() : null,
    createdAt: file.createdAt.toISOString(),
    updatedAt: file.updatedAt.toISOString(),
  }));

  const result: SearchPage = { results, nextCursor };
  await setJSON(cacheKey, result, SEARCH_TTL_SECONDS);
  return result;
}
