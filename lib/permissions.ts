import { Prisma, Role, File, User } from "@prisma/client";
import { AppError } from "@/lib/result";
import { redis, redisKey, NS } from "@/lib/redis";
import { db } from "@/lib/db";
import { folderGrantForPath, isIsolatedPath, isolationGateSql } from "@/lib/folders";

export type AccessLevel = Role;

const RolePriority: Record<Role, number> = {
  SUPERADMIN: 5,
  ADMIN: 4,
  EDITOR: 3,
  VIEWER: 2,
  GUEST: 1,
};

export function hasMinimumLevel(level: AccessLevel, min: AccessLevel) {
  return RolePriority[level] >= RolePriority[min];
}

function maxLevel(a: AccessLevel | null, b: AccessLevel | null): AccessLevel | null {
  if (!a) return b;
  if (!b) return a;
  return RolePriority[a] >= RolePriority[b] ? a : b;
}

type FileForAccess = Pick<
  File,
  "ownerId" | "visibility" | "isMentionRestricted"
>;
type UserWithRole = Pick<User, "id" | "role">;

/**
 * Pure access resolver — the single source of truth for file access rules.
 * Every read path (detail page, download, list, search, bulk ZIP, share token)
 * must agree with this function; the SQL/Prisma predicates below mirror it.
 *
 * Order:
 *   1. SUPERADMIN bypass.
 *   2. Owner → ADMIN.
 *   3. Unowned file + global ADMIN → ADMIN (orphan management).
 *   4. Explicit grant (VIEWER / EDITOR / ADMIN) — on the file directly, via a
 *      group the user belongs to, or inherited from a containing folder
 *      (folder owner = ADMIN, folder shares cascade). Highest wins. Grants let a file
 *      owner share beyond the recipient's system role, except that system
 *      GUESTs stay read-only and no grant confers SUPERADMIN.
 *   5. Mention-restriction gate (applies only to visibility-derived access).
 *   6. PUBLIC visibility: global ADMIN → ADMIN (moderation), user → VIEWER,
 *      anonymous → GUEST.
 * A file's access password (lib/file-password.ts) is a separate gate on
 * content, checked after this resolver. Folder isolation (lib/folders.ts) is
 * applied by the callers before this resolver: an isolated subtree yields no
 * access at all for non-members.
 * The highest level from steps 4 and 6 wins.
 */
export function resolveAccess(
  user: UserWithRole | null,
  file: FileForAccess,
  explicitGrantLevel: Role | null,
  isMentioned: boolean,
): AccessLevel | null {
  if (user?.role === "SUPERADMIN") return "SUPERADMIN";
  if (user && file.ownerId === user.id) return "ADMIN";
  if (user && file.ownerId === null && user.role === "ADMIN") return "ADMIN";

  let grantLevel: AccessLevel | null = null;
  if (user && explicitGrantLevel) {
    grantLevel = explicitGrantLevel === "SUPERADMIN" ? "ADMIN" : explicitGrantLevel;
    if (user.role === "GUEST" && RolePriority[grantLevel] > RolePriority.VIEWER) {
      grantLevel = "VIEWER";
    }
  }

  let visibilityLevel: AccessLevel | null = null;
  const passesMentionGate = !file.isMentionRestricted || (!!user && isMentioned);
  if (file.visibility === "PUBLIC" && passesMentionGate) {
    if (user) {
      visibilityLevel = user.role === "ADMIN" ? "ADMIN" : "VIEWER";
    } else {
      visibilityLevel = "GUEST";
    }
  }

  return maxLevel(grantLevel, visibilityLevel);
}

const PERM_TTL_SECONDS = 60 * 5; // 5 minutes cache TTL
/**
 * Invalidation epochs. Cached decisions embed the current global, per-user and
 * per-file epoch in their key; invalidating sets a fresh epoch value instead
 * of SCANning the keyspace. Epochs outlive every entry keyed under them (TTL >
 * PERM_TTL) and are never reused, so an expired epoch can't resurrect a stale
 * decision.
 */
const EPOCH_TTL_SECONDS = 60 * 60;
const globalEpochKey = redisKey(NS.perm, "epoch");
const userEpochKey = (userId: string) => redisKey(NS.perm, "epoch", "u", userId);
const fileEpochKey = (fileId: string) => redisKey(NS.perm, "epoch", "f", fileId);

async function permCacheKey(userId: string | null, fileId: string): Promise<string> {
  const keys = [globalEpochKey, fileEpochKey(fileId)];
  if (userId) keys.push(userEpochKey(userId));
  const epochs = await redis.mget(...keys);
  return redisKey(NS.perm, userId ?? "guest", fileId, ...epochs.map((e) => e ?? "0"));
}

/**
 * Resolves and caches the access level for a user-file pair. Does not check
 * soft-delete/expiry — callers load the file with the lifecycle filter they
 * need (e.g. recovery flows legitimately operate on soft-deleted rows).
 */
export async function getCachedAccess(
  user: UserWithRole | null,
  fileId: string,
): Promise<AccessLevel | null> {
  const cacheKey = await permCacheKey(user?.id ?? null, fileId);
  const cached = await redis.get(cacheKey);
  if (cached) {
    if (cached === "NONE") return null;
    return cached as AccessLevel;
  }

  const file = await db.file.findUnique({
    where: { id: fileId },
    select: {
      ownerId: true,
      folderPath: true,
      visibility: true,
      isMentionRestricted: true,
    },
  });
  if (!file) throw AppError.notFound("File not found");

  let explicitGrantLevel: Role | null = null;
  let isMentioned = false;
  let ttl = PERM_TTL_SECONDS;
  // Isolated folders override every other rule, the file owner's included.
  let isolatedOut = false;

  if (user && user.role !== "SUPERADMIN" && file.ownerId !== user.id) {
    const now = new Date();
    const [perm, groupGrants, folderGrant] = await Promise.all([
      db.filePermission.findUnique({
        where: { fileId_userId: { fileId, userId: user.id } },
        select: { role: true, expiresAt: true },
      }),
      db.fileGroupPermission.findMany({
        where: {
          fileId,
          group: { members: { some: { userId: user.id } } },
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        select: { role: true, expiresAt: true },
      }),
      folderGrantForPath(user, file.folderPath),
    ]);
    isolatedOut = folderGrant.blocked;

    // Highest of the direct grant, every group grant the user inherits, and
    // grants from containing folders (ownership or folder shares).
    const grants = [
      ...(perm && (!perm.expiresAt || perm.expiresAt > now) ? [perm] : []),
      ...groupGrants,
      ...(folderGrant.level
        ? [{ role: folderGrant.level, expiresAt: folderGrant.earliestExpiry }]
        : []),
    ];
    for (const grant of grants) {
      explicitGrantLevel = maxLevel(explicitGrantLevel, grant.role);
      // Never cache a time-limited grant past its expiry.
      if (grant.expiresAt) {
        const remaining = Math.ceil((grant.expiresAt.getTime() - now.getTime()) / 1000);
        ttl = Math.max(1, Math.min(ttl, remaining));
      }
    }

    if (file.isMentionRestricted) {
      const mention = await db.fileMention.findUnique({
        where: { fileId_mentionedUserId: { fileId, mentionedUserId: user.id } },
        select: { id: true },
      });
      isMentioned = !!mention;
    }
  } else if (user && user.role !== "SUPERADMIN") {
    // Owner path above skipped the folder lookup; still honor isolation.
    isolatedOut = (await folderGrantForPath(user, file.folderPath)).blocked;
  } else if (!user) {
    isolatedOut = await isIsolatedPath(file.folderPath);
  }

  const level = isolatedOut ? null : resolveAccess(user, file, explicitGrantLevel, isMentioned);
  await redis.set(cacheKey, level ?? "NONE", "EX", ttl);
  return level;
}

/**
 * Validates permission against a minimum level and throws 403 AppError if insufficient.
 */
export async function requireAccess(
  user: UserWithRole | null,
  fileId: string,
  min: AccessLevel,
): Promise<AccessLevel> {
  const level = await getCachedAccess(user, fileId);
  if (!level || !hasMinimumLevel(level, min)) {
    throw AppError.forbidden();
  }
  return level;
}

/**
 * Whether a user may contribute collaborative content (notes, tags) to a file.
 * Plain visibility-derived VIEWER access is NOT enough: only EDITOR+ (editors,
 * managers, owners) and mentioned users may contribute.
 */
export async function requireContributor(
  user: UserWithRole,
  fileId: string,
): Promise<AccessLevel> {
  const level = await getCachedAccess(user, fileId);
  if (!level) throw AppError.forbidden();
  if (hasMinimumLevel(level, "EDITOR")) return level;

  const mention = await db.fileMention.findUnique({
    where: { fileId_mentionedUserId: { fileId, mentionedUserId: user.id } },
    select: { id: true },
  });
  if (!mention) {
    throw AppError.forbidden("Only collaborators can contribute to this file");
  }
  return level;
}

/**
 * Invalidates cached permission decisions for a user, a file, both, or (both
 * null) everything. O(1): bumps the matching epoch rather than scanning keys.
 */
export async function invalidatePermCache(userId: string | null, fileId: string | null) {
  // ponytail: user+file bumps the whole file's epoch; a per-pair epoch isn't worth a 4th key.
  const key = fileId ? fileEpochKey(fileId) : userId ? userEpochKey(userId) : globalEpochKey;
  const epoch = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await redis.set(key, epoch, "EX", EPOCH_TTL_SECONDS);
}

type ListUser = { id: string; role: string } | null;

/**
 * Raw-SQL predicate (table alias `f`) selecting the live files a user can read.
 * Mirrors `resolveAccess` exactly, plus the soft-delete and expiry filters.
 */
export function accessibleFilesSql(user: ListUser): Prisma.Sql {
  const live = Prisma.sql`f."deletedAt" IS NULL AND (f."expiresAt" IS NULL OR f."expiresAt" > NOW())`;

  if (!user) {
    return Prisma.sql`${live} AND f.visibility = 'PUBLIC' AND f."isMentionRestricted" = false
      AND ${isolationGateSql(null, Prisma.sql`f."folderPath"`)}`;
  }
  if (user.role === "SUPERADMIN") return live;

  const unowned = user.role === "ADMIN" ? Prisma.sql`OR f."ownerId" IS NULL` : Prisma.empty;

  return Prisma.sql`${live} AND ${isolationGateSql(user, Prisma.sql`f."folderPath"`)} AND (
    f."ownerId" = ${user.id}
    ${unowned}
    OR EXISTS (
      SELECT 1 FROM file_permission fp
      WHERE fp."fileId" = f.id AND fp."userId" = ${user.id}
        AND (fp."expiresAt" IS NULL OR fp."expiresAt" > NOW())
    )
    OR EXISTS (
      SELECT 1 FROM file_group_permission fgp
      JOIN group_member gm ON gm."groupId" = fgp."groupId"
      WHERE fgp."fileId" = f.id AND gm."userId" = ${user.id}
        AND (fgp."expiresAt" IS NULL OR fgp."expiresAt" > NOW())
    )
    OR EXISTS (
      SELECT 1 FROM folder fo
      WHERE (f."folderPath" = fo.path OR starts_with(f."folderPath", fo.path || '/'))
        AND (
          fo."ownerId" = ${user.id}
          OR fo."dedicatedUserId" = ${user.id}
          OR fo."dedicatedGroupId" IN (SELECT gmd."groupId" FROM group_member gmd WHERE gmd."userId" = ${user.id})
          OR EXISTS (
            SELECT 1 FROM folder_permission fop
            WHERE fop."folderId" = fo.id
              AND (fop."expiresAt" IS NULL OR fop."expiresAt" > NOW())
              AND (
                fop."userId" = ${user.id}
                OR fop."groupId" IN (SELECT gm2."groupId" FROM group_member gm2 WHERE gm2."userId" = ${user.id})
              )
          )
        )
    )
    OR (
      f.visibility = 'PUBLIC'
      AND (
        f."isMentionRestricted" = false
        OR EXISTS (SELECT 1 FROM file_mention fm WHERE fm."fileId" = f.id AND fm."mentionedUserId" = ${user.id})
      )
    )
  )`;
}

/**
 * Of the given file ids, return those the user can read (live files only).
 * Built on `accessibleFilesSql`, so it honors every grant source.
 */
export async function filterAccessibleFileIds(
  user: ListUser,
  fileIds: string[],
): Promise<Set<string>> {
  if (fileIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT f.id FROM "file" f
    WHERE f.id = ANY(${fileIds}::text[]) AND ${accessibleFilesSql(user)}
  `;
  return new Set(rows.map((r) => r.id));
}
