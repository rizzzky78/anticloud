import { Prisma, type ScanStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { accessibleFilesSql } from "@/lib/permissions";
import { isolationGateSql } from "@/lib/folders";
import { getJSON, setJSON } from "@/lib/cache";
import { NS, redisKey } from "@/lib/redis";
import { currentSearchEpoch } from "@/lib/search";
import { scanBlock, type ScanBlock } from "@/lib/scan";

// ─── Types ────────────────────────────────────────────────────────────────────

export type BucketKey =
  | "today"
  | "yesterday"
  | "this_week"
  | "this_month"
  | string; // YYYY-MM for older months

export interface FileListEntry {
  id: string;
  ownerId: string | null;
  displayName: string;
  mimeType: string;
  /** Serialised BigInt string. */
  size: string;
  visibility: string;
  folderPath: string;
  guestAccess: boolean;
  isReadOnly: boolean;
  isMentionRestricted: boolean;
  /** An access password is set (lib/file-password.ts). */
  hasPassword: boolean;
  /** Starred by the requesting user (plan/phase-17). */
  starred?: boolean;
  /** Current content version; busts the cached preview when content changes. */
  version: number;
  /** A worker-rendered preview exists for the current content (plan/phase-26). */
  hasThumbnail: boolean;
  /** Antivirus verdict of the current content (plan/phase-25); null = never scanned. */
  scanStatus: ScanStatus | null;
  /** Whether the antivirus gate withholds the bytes from this viewer (lib/scan.ts). */
  contentBlocked: ScanBlock;
  createdAt: string;
  updatedAt: string;
  bucket: BucketKey;
}

export interface FileBucket {
  key: BucketKey;
  /** Human-readable label for the UI, e.g. "This Week" or "March 2024". */
  label: string;
  files: FileListEntry[];
}

export interface ListOptions {
  /** Restrict to a specific virtual folder path. */
  folderPath?: string;
  /** Max files per page (default 50). */
  pageSize?: number;
  /** Rows to skip (default 0). Prefer `cursor`/`before` for deep pages. */
  offset?: number;
  /** Opaque cursor from `FilePage.nextCursor`: rows after it. */
  cursor?: string | null;
  /** Opaque cursor from `FilePage.prevCursor`: rows before it. */
  before?: string | null;
  /** `date` (default) keeps date buckets; `name`/`size` return one sorted list. */
  sort?: FileSort;
  /** Sort direction (default: newest / A→Z / largest first as appropriate). */
  dir?: "asc" | "desc";
}

export type FileSort = "date" | "name" | "size";

/** One keyset-paginated page of a listing. */
export interface FilePage {
  buckets: FileBucket[];
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** Pass as `before` for the previous page; null on the first page. */
  prevCursor: string | null;
}

// ─── Raw DB row returned by $queryRaw ─────────────────────────────────────────

interface RawFileRow {
  id: string;
  owner_id: string | null;
  display_name: string;
  mime_type: string;
  size: bigint;
  visibility: string;
  folder_path: string;
  guest_access: boolean;
  is_read_only: boolean;
  is_mention_restricted: boolean;
  has_password: boolean;
  is_starred: boolean;
  version: number;
  has_thumbnail: boolean;
  scan_status: ScanStatus | null;
  uploader_id: string | null;
  name_key: string;
  created_at: Date;
  updated_at: Date;
  bucket: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function bucketLabel(key: string): string {
  switch (key) {
    case "today":      return "Today";
    case "yesterday":  return "Yesterday";
    case "this_week":  return "This Week";
    case "this_month": return "This Month";
    default: {
      const [year, month] = key.split("-");
      if (!year || !month) return key;
      const d = new Date(Number(year), Number(month) - 1, 1);
      return d.toLocaleDateString("en-US", { year: "numeric", month: "long" });
    }
  }
}

/**
 * The date-bucketing CASE expression used in every query variant.
 * Returns 'today' | 'yesterday' | 'this_week' | 'this_month' | 'YYYY-MM'.
 * Bucketing happens server-side in Postgres (date_trunc) so the client
 * receives a pre-grouped shape without re-computing dates.
 */
const BUCKET_EXPR = Prisma.sql`
  CASE
    WHEN f."createdAt" >= date_trunc('day', NOW())
      THEN 'today'
    WHEN f."createdAt" >= date_trunc('day', NOW()) - INTERVAL '1 day'
      THEN 'yesterday'
    WHEN f."createdAt" >= date_trunc('week', NOW())
      THEN 'this_week'
    WHEN f."createdAt" >= date_trunc('month', NOW())
      THEN 'this_month'
    ELSE to_char(date_trunc('month', f."createdAt"), 'YYYY-MM')
  END
`;

/** Columns for listings; `is_starred` is resolved for the requesting user. */
function selectCols(userId: string | null): Prisma.Sql {
  const starredExpr = userId
    ? Prisma.sql`EXISTS (SELECT 1 FROM file_star fs WHERE fs."fileId" = f.id AND fs."userId" = ${userId})`
    : Prisma.sql`false`;
  return Prisma.sql`
  f.id,
  f."ownerId"             AS owner_id,
  f."displayName"         AS display_name,
  f."mimeType"            AS mime_type,
  f.size,
  f.visibility,
  f."folderPath"          AS folder_path,
  f."guestAccess"         AS guest_access,
  f."isReadOnly"          AS is_read_only,
  f."isMentionRestricted" AS is_mention_restricted,
  (f."accessPasswordHash" IS NOT NULL) AS has_password,
  ${starredExpr} AS is_starred,
  f.version,
  (f."thumbnailKey" IS NOT NULL) AS has_thumbnail,
  f."scanStatus"::text    AS scan_status,
  COALESCE(f."contentUploadedById", f."ownerId") AS uploader_id,
  lower(f."displayName")  AS name_key,
  f."createdAt"           AS created_at,
  f."updatedAt"           AS updated_at,
  ${BUCKET_EXPR} AS bucket
`;
}

function toEntry(r: RawFileRow, viewerId: string | null): FileListEntry {
  return {
    id: r.id,
    ownerId: r.owner_id,
    displayName: r.display_name,
    mimeType: r.mime_type,
    size: r.size.toString(),
    visibility: r.visibility,
    folderPath: r.folder_path,
    guestAccess: r.guest_access,
    isReadOnly: r.is_read_only,
    isMentionRestricted: r.is_mention_restricted,
    hasPassword: r.has_password,
    starred: r.is_starred,
    version: r.version,
    hasThumbnail: r.has_thumbnail,
    scanStatus: r.scan_status,
    contentBlocked: scanBlock({ scanStatus: r.scan_status, uploaderId: r.uploader_id }, viewerId),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    bucket: r.bucket,
  };
}

function groupRows(rows: RawFileRow[], viewerId: string | null): FileBucket[] {
  const map = new Map<string, FileListEntry[]>();
  const order: string[] = [];

  for (const r of rows) {
    if (!map.has(r.bucket)) {
      map.set(r.bucket, []);
      order.push(r.bucket);
    }
    map.get(r.bucket)!.push(toEntry(r, viewerId));
  }

  return order.map((key) => ({
    key,
    label: bucketLabel(key),
    files: map.get(key)!,
  }));
}

// ─── Public API ───────────────────────────────────────────────────────────────

// ─── Keyset cursors ───────────────────────────────────────────────────────────

/** Cursor payload: sort + direction it was issued for, sort key, row id. */
type CursorData = { s: FileSort; d: "asc" | "desc"; v: string; id: string };

function sortKeyOf(r: RawFileRow, sort: FileSort): string {
  if (sort === "name") return r.name_key;
  if (sort === "size") return r.size.toString();
  return r.created_at.toISOString();
}

function encodeCursor(r: RawFileRow, sort: FileSort, dir: "asc" | "desc"): string {
  const data: CursorData = { s: sort, d: dir, v: sortKeyOf(r, sort), id: r.id };
  return Buffer.from(JSON.stringify(data)).toString("base64url");
}

/** Decode a cursor; null when malformed or issued for a different sort. */
function decodeCursor(raw: string | null | undefined, sort: FileSort, dir: "asc" | "desc"): CursorData | null {
  if (!raw || raw.length > 2048) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as CursorData;
    if (c.s !== sort || c.d !== dir || typeof c.v !== "string" || typeof c.id !== "string") return null;
    if (sort === "size" && !/^\d{1,20}$/.test(c.v)) return null;
    if (sort === "date" && Number.isNaN(Date.parse(c.v))) return null;
    return c;
  } catch {
    return null;
  }
}

/** SQL sort key expression and the cursor value cast to its type. */
function keyExpr(sort: FileSort): Prisma.Sql {
  if (sort === "name") return Prisma.sql`lower(f."displayName")`;
  if (sort === "size") return Prisma.sql`f.size`;
  return Prisma.sql`f."createdAt"`;
}

/** Cursor value typed to match the key column ("createdAt" is a UTC timestamp). */
function keyValue(sort: FileSort, v: string): Prisma.Sql {
  if (sort === "size") return Prisma.sql`${v}::bigint`;
  if (sort === "date") return Prisma.sql`(${v}::timestamptz AT TIME ZONE 'UTC')`;
  return Prisma.sql`${v}`;
}

/**
 * Return one page of files, scoped strictly to what `user` may see, with
 * keyset cursors (stable under concurrent inserts, O(page) at any depth).
 *
 * Visibility rules applied in SQL:
 *  - Unauthenticated  → PUBLIC (not mention-restricted) only.
 *  - SUPERADMIN       → all non-deleted files.
 *  - ADMIN            → own + PUBLIC + explicit grants + unowned-private.
 *  - Regular user     → own + PUBLIC + explicit grants.
 *
 * The date bucketing CASE expression runs in Postgres so the response already
 * carries the grouped shape; no client-side recompute needed.
 */
export async function listFilesPage(
  user: { id: string; role: string } | null,
  options: ListOptions = {},
): Promise<FilePage> {
  const { pageSize = 50, sort = "date" } = options;
  const dir = options.dir ?? (sort === "name" ? "asc" : "desc");
  const after = decodeCursor(options.cursor, sort, dir);
  const before = after ? null : decodeCursor(options.before, sort, dir);
  const anchor = after ?? before;
  // Walking backwards reads in the opposite order, then flips the page.
  const effectiveDir = before ? (dir === "asc" ? "desc" : "asc") : dir;
  const direction = effectiveDir === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  const key = keyExpr(sort);

  const folderFilter = options.folderPath != null
    ? Prisma.sql`AND f."folderPath" = ${options.folderPath}`
    : Prisma.empty;
  const cursorFilter = anchor
    ? effectiveDir === "asc"
      ? Prisma.sql`AND (${key}, f.id) > (${keyValue(sort, anchor.v)}, ${anchor.id})`
      : Prisma.sql`AND (${key}, f.id) < (${keyValue(sort, anchor.v)}, ${anchor.id})`
    : Prisma.empty;
  const offset = anchor ? 0 : (options.offset ?? 0);

  const fetched = await db.$queryRaw<RawFileRow[]>`
    SELECT ${selectCols(user?.id ?? null)}
    FROM "file" f
    WHERE ${accessibleFilesSql(user)}
      ${folderFilter}
      ${cursorFilter}
    ORDER BY ${key} ${direction}, f.id ${direction}
    LIMIT ${pageSize + 1} OFFSET ${offset}
  `;

  const hasMore = fetched.length > pageSize;
  const rows = fetched.slice(0, pageSize);
  if (before) rows.reverse();

  const first = rows[0];
  const last = rows[rows.length - 1];
  const nextCursor = last && (before || hasMore) ? encodeCursor(last, sort, dir) : null;
  const prevCursor =
    first && (before ? hasMore : !!after || offset > 0) ? encodeCursor(first, sort, dir) : null;

  let buckets: FileBucket[];
  const viewerId = user?.id ?? null;
  if (sort === "date") buckets = groupRows(rows, viewerId);
  // Name/size sorts read better as one flat list than as date buckets.
  else
    buckets = rows.length === 0
      ? []
      : [{ key: "all", label: sort === "name" ? "By name" : "By size", files: rows.map((r) => toEntry(r, viewerId)) }];

  return { buckets, nextCursor, prevCursor };
}

/** Bucketed files for one page (offset-based; see `listFilesPage`). */
export async function listFilesGrouped(
  user: { id: string; role: string } | null,
  options: ListOptions = {},
): Promise<FileBucket[]> {
  return (await listFilesPage(user, options)).buckets;
}

// ─── Recycle bin (user-scoped soft-deleted files) ─────────────────────────────

/** Grace window before phase-09 cron hard-deletes a soft-deleted file. */
const GRACE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface DeletedFileEntry {
  id: string;
  displayName: string;
  mimeType: string;
  /** Serialised BigInt string. */
  size: string;
  folderPath: string;
  deletedAt: string;
}

export interface DeletedFilePage {
  files: DeletedFileEntry[];
  /** Pass back as `cursor` for older entries; null on the last page. */
  nextCursor: string | null;
}

const TRASH_PAGE_SIZE = 100;

/** Opaque (timestamp, id) keyset cursor shared by trash, starred and recent. */
function encodeTimeCursor(d: Date, id: string): string {
  return Buffer.from(JSON.stringify({ d: d.toISOString(), id })).toString("base64url");
}

function decodeTimeCursor(raw: string | null | undefined): { d: Date; id: string } | null {
  if (!raw || raw.length > 512) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { d?: unknown; id?: unknown };
    if (typeof c.d !== "string" || typeof c.id !== "string") return null;
    const d = new Date(c.d);
    return Number.isNaN(d.getTime()) ? null : { d, id: c.id };
  } catch {
    return null;
  }
}

/**
 * List the soft-deleted files the given user may restore — files they own or
 * hold an ADMIN/SUPERADMIN grant on — still inside the 30-day grace window,
 * most recently deleted first, keyset-paginated on (deletedAt, id).
 * This is the user-facing recycle bin (distinct from the SUPERADMIN admin bin,
 * which lists every deleted file).
 */
export async function listDeletedFilesForUser(
  user: { id: string; role: string },
  options: { cursor?: string | null; pageSize?: number } = {},
): Promise<DeletedFilePage> {
  const pageSize = options.pageSize ?? TRASH_PAGE_SIZE;
  const graceCutoff = new Date(Date.now() - GRACE_WINDOW_MS);
  const cursor = decodeTimeCursor(options.cursor);

  const rows = await db.file.findMany({
    where: {
      deletedAt: { not: null, gt: graceCutoff },
      OR: [
        { ownerId: user.id },
        {
          permissions: {
            some: {
              userId: user.id,
              role: { in: ["ADMIN", "SUPERADMIN"] },
            },
          },
        },
      ],
      ...(cursor
        ? {
            AND: [
              {
                OR: [
                  { deletedAt: { lt: cursor.d } },
                  { deletedAt: cursor.d, id: { lt: cursor.id } },
                ],
              },
            ],
          }
        : {}),
    },
    orderBy: [{ deletedAt: "desc" }, { id: "desc" }],
    take: pageSize + 1,
    select: {
      id: true,
      displayName: true,
      mimeType: true,
      size: true,
      folderPath: true,
      deletedAt: true,
    },
  });

  const page = rows.slice(0, pageSize);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > pageSize && last?.deletedAt ? encodeTimeCursor(last.deletedAt, last.id) : null;

  return {
    files: page.map((f) => ({
      id: f.id,
      displayName: f.displayName,
      mimeType: f.mimeType,
      size: f.size.toString(),
      folderPath: f.folderPath,
      deletedAt: f.deletedAt!.toISOString(),
    })),
    nextCursor,
  };
}

export function getImmediateSubfolders(currentPath: string, allPaths: string[]): string[] {
  const normalizedCurrent = currentPath.endsWith("/") ? currentPath : currentPath + "/";
  const subfolders = new Set<string>();

  for (const path of allPaths) {
    if (path === currentPath) continue;
    if (path.startsWith(normalizedCurrent)) {
      const relative = path.slice(normalizedCurrent.length);
      const firstSegment = relative.split("/")[0];
      if (firstSegment) {
        subfolders.add(normalizedCurrent + firstSegment);
      }
    }
  }

  return Array.from(subfolders);
}

/** Visible folder paths change only on writes that also bump the search epoch. */
const FOLDER_PATHS_TTL_SECONDS = 120;

/**
 * Every folder path the user can see (from visible files and folder rows).
 * Scans all accessible files, so it is cached per user under the search
 * epoch, which every upload/move/delete/share bumps.
 */
export async function listUserFolderPaths(
  user: { id: string; role: string } | null,
): Promise<string[]> {
  const epoch = await currentSearchEpoch().catch(() => null);
  const cacheKey = epoch ? redisKey(NS.folders, user ? `${user.id}:${user.role}` : "guest", epoch) : null;
  if (cacheKey) {
    const cached = await getJSON<string[]>(cacheKey).catch(() => null);
    if (cached) return cached;
  }
  const paths = await queryUserFolderPaths(user);
  if (cacheKey) await setJSON(cacheKey, paths, FOLDER_PATHS_TTL_SECONDS).catch(() => {});
  return paths;
}

async function queryUserFolderPaths(
  user: { id: string; role: string } | null,
): Promise<string[]> {
  const rows = await db.$queryRaw<{ folder_path: string }[]>`
    SELECT DISTINCT f."folderPath" AS folder_path
    FROM "file" f
    WHERE ${accessibleFilesSql(user)}
  `;
  const paths = new Set(rows.map((r) => r.folder_path));
  if (user) {
    for (const path of await listVisibleFolderRows(user)) paths.add(path);
  }
  return Array.from(paths);
}

/**
 * Folder entities (plan/phase-16) the user can see even when they hold no
 * visible files: folders they own or that sit inside a folder they own or
 * that is shared with them (directly or via a group). Superadmins see all.
 */
async function listVisibleFolderRows(user: { id: string; role: string }): Promise<string[]> {
  if (user.role === "SUPERADMIN") {
    const all = await db.folder.findMany({ select: { path: true } });
    return all.map((f) => f.path);
  }
  const rows = await db.$queryRaw<{ path: string }[]>`
    SELECT fo.path FROM folder fo
    WHERE ${isolationGateSql(user, Prisma.sql`fo.path`)}
    AND EXISTS (
      SELECT 1 FROM folder anc
      WHERE (fo.path = anc.path OR starts_with(fo.path, anc.path || '/'))
        AND (
          anc."ownerId" = ${user.id}
          OR anc."dedicatedUserId" = ${user.id}
          OR anc."dedicatedGroupId" IN (SELECT gmd."groupId" FROM group_member gmd WHERE gmd."userId" = ${user.id})
          OR EXISTS (
            SELECT 1 FROM folder_permission fop
            WHERE fop."folderId" = anc.id
              AND (fop."expiresAt" IS NULL OR fop."expiresAt" > NOW())
              AND (
                fop."userId" = ${user.id}
                OR fop."groupId" IN (SELECT gm."groupId" FROM group_member gm WHERE gm."userId" = ${user.id})
              )
          )
        )
    )
  `;
  return rows.map((r) => r.path);
}

/** Default page size for the Starred and Recent views. */
const SIDE_LIST_PAGE_SIZE = 50;

type TimedRow = RawFileRow & { sort_at: Date };

/** Cursor filter on a (timestamp, id) pair; `ts`/`id` are SQL column expressions. */
function timeCursorSql(cursor: { d: Date; id: string } | null, ts: Prisma.Sql, id: Prisma.Sql): Prisma.Sql {
  if (!cursor) return Prisma.empty;
  return Prisma.sql`AND (${ts}, ${id}) < ((${cursor.d.toISOString()}::timestamptz AT TIME ZONE 'UTC'), ${cursor.id})`;
}

function sidePage(
  rows: TimedRow[],
  pageSize: number,
  key: string,
  label: string,
  viewerId: string,
): FilePage {
  const page = rows.slice(0, pageSize);
  const last = page[page.length - 1];
  return {
    buckets: page.length === 0 ? [] : [{ key, label, files: page.map((r) => toEntry(r, viewerId)) }],
    nextCursor: rows.length > pageSize && last ? encodeTimeCursor(last.sort_at, last.id) : null,
    prevCursor: null,
  };
}

/**
 * Starred files the user can still read, most recently starred first,
 * keyset-paginated on (starredAt, fileId).
 */
export async function listStarredFilesPage(
  user: { id: string; role: string },
  options: { cursor?: string | null; pageSize?: number } = {},
): Promise<FilePage> {
  const pageSize = options.pageSize ?? SIDE_LIST_PAGE_SIZE;
  const cursor = decodeTimeCursor(options.cursor);
  const rows = await db.$queryRaw<TimedRow[]>`
    SELECT ${selectCols(user.id)}, s."createdAt" AS sort_at
    FROM "file" f
    JOIN file_star s ON s."fileId" = f.id AND s."userId" = ${user.id}
    WHERE ${accessibleFilesSql(user)}
      ${timeCursorSql(cursor, Prisma.sql`s."createdAt"`, Prisma.sql`s."fileId"`)}
    ORDER BY s."createdAt" DESC, s."fileId" DESC
    LIMIT ${pageSize + 1}
  `;
  return sidePage(rows, pageSize, "starred", "Starred", user.id);
}

/** First page of starred files (see `listStarredFilesPage`). */
export async function listStarredFiles(user: { id: string; role: string }): Promise<FileBucket[]> {
  return (await listStarredFilesPage(user)).buckets;
}

/** Audit actions that count as "working on" a file for the Recent view. */
const RECENT_ACTIONS = [
  "file.upload",
  "file.download",
  "file.replace",
  "file.rename",
  "file.move",
  "file.version_restore",
  "note.save",
  "tag.add",
];

/** Recent covers at most this many most-recently-touched files. */
const RECENT_MAX_FILES = 500;

/**
 * Files the user recently uploaded, opened or edited (from the audit trail),
 * newest activity first, limited to files they can still read and
 * keyset-paginated on (lastActivity, fileId).
 */
export async function listRecentFilesPage(
  user: { id: string; role: string },
  options: { cursor?: string | null; pageSize?: number } = {},
): Promise<FilePage> {
  const pageSize = options.pageSize ?? SIDE_LIST_PAGE_SIZE;
  const cursor = decodeTimeCursor(options.cursor);
  // ponytail: the CTE re-aggregates the user's 30-day audit rows per page; it is
  // bounded by (actorId, createdAt) and RECENT_MAX_FILES. Materialize per user if it shows up.
  const rows = await db.$queryRaw<TimedRow[]>`
    WITH recent AS (
      SELECT a."targetId" AS file_id, MAX(a."createdAt") AS last_at
      FROM audit_log a
      WHERE a."actorId" = ${user.id}
        AND a."targetType" = 'file'
        AND a.action = ANY(${RECENT_ACTIONS}::text[])
        AND a."createdAt" > NOW() - INTERVAL '30 days'
      GROUP BY a."targetId"
      ORDER BY last_at DESC
      LIMIT ${RECENT_MAX_FILES}
    )
    SELECT ${selectCols(user.id)}, r.last_at AS sort_at
    FROM recent r
    JOIN "file" f ON f.id = r.file_id
    WHERE ${accessibleFilesSql(user)}
      ${timeCursorSql(cursor, Prisma.sql`r.last_at`, Prisma.sql`r.file_id`)}
    ORDER BY r.last_at DESC, r.file_id DESC
    LIMIT ${pageSize + 1}
  `;
  return sidePage(rows, pageSize, "recent", "Recent", user.id);
}

/** First page of recent files (see `listRecentFilesPage`). */
export async function listRecentFiles(user: { id: string; role: string }): Promise<FileBucket[]> {
  return (await listRecentFilesPage(user)).buckets;
}
