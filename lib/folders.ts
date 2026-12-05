import { Prisma, type Role } from "@prisma/client";
import { db } from "@/lib/db";
import { AppError } from "@/lib/result";

/**
 * Folder access (plan/phase-16).
 *
 * Files live at `File.folderPath`. A `Folder` row for a path (or any ancestor)
 * adds an owner and folder shares that cascade to everything below it:
 *   - the owner of a containing folder manages every file inside (ADMIN);
 *   - a folder share (user or group) grants its level to the whole subtree.
 *   - a dedicated folder grants `dedicatedRole` to its dedicated user / the
 *     members of its dedicated group, over the whole subtree;
 *   - an isolated folder hides its whole subtree from everyone who is not a
 *     member of it (superadmin, owner, dedicated user/group, or a share on
 *     that folder itself), overriding file visibility and file/subfolder shares.
 * Paths with no Folder row anywhere in their chain stay an open namespace, so
 * existing deployments keep working unchanged.
 */

const RANK: Record<Role, number> = { GUEST: 1, VIEWER: 2, EDITOR: 3, ADMIN: 4, SUPERADMIN: 5 };

function higher(a: Role | null, b: Role | null): Role | null {
  if (!a) return b;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

export function rankOf(role: Role): number {
  return RANK[role];
}

/** `/a/b/c` → [`/a`, `/a/b`, `/a/b/c`]. Root has no ancestors. */
export function ancestorPaths(path: string): string[] {
  const segments = path.split("/").filter(Boolean);
  const out: string[] = [];
  let running = "";
  for (const seg of segments) {
    running += "/" + seg;
    out.push(running);
  }
  return out;
}

export function folderName(path: string): string {
  const segments = path.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? "/";
}

export function parentPath(path: string): string {
  const segments = path.split("/").filter(Boolean);
  segments.pop();
  return "/" + segments.join("/");
}

export interface FolderGrant {
  /** Highest level granted through folder ownership, dedication or shares. */
  level: Role | null;
  /** Earliest expiry among the grants that apply (for cache TTL capping). */
  earliestExpiry: Date | null;
  /** True when at least one Folder row exists along the path. */
  governed: boolean;
  /** An isolated folder along the path excludes this user: no access at all. */
  blocked: boolean;
}

/** Level a user holds on `folderPath` through folder ownership, dedication and shares. */
export async function folderGrantForPath(
  user: { id: string; role: Role },
  folderPath: string,
): Promise<FolderGrant> {
  const chain = ancestorPaths(folderPath);
  if (chain.length === 0) return { level: null, earliestExpiry: null, governed: false, blocked: false };

  const now = new Date();
  const folders = await db.folder.findMany({
    where: { path: { in: chain } },
    select: {
      ownerId: true,
      isolated: true,
      dedicatedUserId: true,
      dedicatedRole: true,
      dedicatedGroup: {
        select: { members: { where: { userId: user.id }, select: { userId: true }, take: 1 } },
      },
      permissions: {
        where: {
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          AND: [
            {
              OR: [
                { userId: user.id },
                { group: { members: { some: { userId: user.id } } } },
              ],
            },
          ],
        },
        select: { role: true, expiresAt: true },
      },
    },
  });

  let level: Role | null = null;
  let earliestExpiry: Date | null = null;
  let blocked = false;
  for (const folder of folders) {
    const isOwner = folder.ownerId === user.id;
    const isDedicated =
      folder.dedicatedUserId === user.id || (folder.dedicatedGroup?.members.length ?? 0) > 0;
    if (isOwner) level = higher(level, "ADMIN");
    if (isDedicated) level = higher(level, folder.dedicatedRole === "SUPERADMIN" ? "ADMIN" : folder.dedicatedRole);
    for (const grant of folder.permissions) {
      level = higher(level, grant.role === "SUPERADMIN" ? "ADMIN" : grant.role);
      if (grant.expiresAt && (!earliestExpiry || grant.expiresAt < earliestExpiry)) {
        earliestExpiry = grant.expiresAt;
      }
    }
    if (folder.isolated && !isOwner && !isDedicated && folder.permissions.length === 0) {
      blocked = true;
    }
  }
  if (user.role === "SUPERADMIN") blocked = false;
  if (blocked) return { level: null, earliestExpiry, governed: true, blocked };
  // System guests stay read-only whatever the folder share says.
  if (user.role === "GUEST" && level && RANK[level] > RANK.VIEWER) level = "VIEWER";

  return { level, earliestExpiry, governed: folders.length > 0, blocked };
}

/** True when `folderPath` lies inside an isolated folder (anonymous access gate). */
export async function isIsolatedPath(folderPath: string): Promise<boolean> {
  const chain = ancestorPaths(folderPath);
  if (chain.length === 0) return false;
  const count = await db.folder.count({ where: { path: { in: chain }, isolated: true } });
  return count > 0;
}

/**
 * Raw-SQL predicate: the path expression `pathExpr` (e.g. `f."folderPath"`)
 * is NOT inside an isolated folder this user is not a member of. Mirrors the
 * `blocked` flag of `folderGrantForPath`. Anonymous users are excluded from
 * every isolated subtree; superadmins never are.
 */
export function isolationGateSql(
  user: { id: string; role: string } | null,
  pathExpr: Prisma.Sql,
): Prisma.Sql {
  if (user?.role === "SUPERADMIN") return Prisma.sql`TRUE`;
  const covers = Prisma.sql`(${pathExpr} = iso.path OR starts_with(${pathExpr}, iso.path || '/'))`;
  if (!user) {
    return Prisma.sql`NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated AND ${covers})`;
  }
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM folder iso
    WHERE iso.isolated AND ${covers}
      AND iso."ownerId" IS DISTINCT FROM ${user.id}
      AND iso."dedicatedUserId" IS DISTINCT FROM ${user.id}
      AND NOT EXISTS (
        SELECT 1 FROM group_member igm
        WHERE igm."groupId" = iso."dedicatedGroupId" AND igm."userId" = ${user.id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM folder_permission ifp
        WHERE ifp."folderId" = iso.id
          AND (ifp."expiresAt" IS NULL OR ifp."expiresAt" > NOW())
          AND (
            ifp."userId" = ${user.id}
            OR ifp."groupId" IN (SELECT igm2."groupId" FROM group_member igm2 WHERE igm2."userId" = ${user.id})
          )
      )
  )`;
}

export interface FolderDedication {
  kind: "user" | "group";
  id: string;
  name: string;
  role: Role;
}

export interface FolderAccess {
  path: string;
  /** A Folder row exists for exactly this path. */
  exists: boolean;
  ownerId: string | null;
  ownerName: string | null;
  level: Role | null;
  /** May upload files / create subfolders here. */
  canUpload: boolean;
  /** May rename, move, delete and share this folder. */
  canManage: boolean;
  /** May change dedication/isolation: the folder owner or a superadmin. */
  canConfigure: boolean;
  /** Dedicated user/group of exactly this folder. */
  dedication: FolderDedication | null;
  /** This folder (exactly) is isolated. */
  isolated: boolean;
  /** Some ancestor (or this folder) is isolated. */
  insideIsolated: boolean;
}

/** Resolve what a user may do with a folder path. */
export async function getFolderAccess(
  user: { id: string; role: Role },
  path: string,
): Promise<FolderAccess> {
  const folder =
    path === "/"
      ? null
      : await db.folder.findUnique({
          where: { path },
          select: {
            ownerId: true,
            owner: { select: { name: true } },
            isolated: true,
            dedicatedRole: true,
            dedicatedUser: { select: { id: true, name: true } },
            dedicatedGroup: { select: { id: true, name: true } },
          },
        });

  const dedication: FolderDedication | null = folder?.dedicatedUser
    ? { kind: "user", ...folder.dedicatedUser, role: folder.dedicatedRole }
    : folder?.dedicatedGroup
      ? { kind: "group", ...folder.dedicatedGroup, role: folder.dedicatedRole }
      : null;

  const base = {
    path,
    exists: !!folder,
    ownerId: folder?.ownerId ?? null,
    ownerName: folder?.owner?.name ?? null,
    dedication,
    isolated: folder?.isolated ?? false,
    insideIsolated: path !== "/" && (await isIsolatedPath(path)),
  };

  if (user.role === "SUPERADMIN") {
    return {
      ...base,
      level: "SUPERADMIN",
      canUpload: true,
      canManage: path !== "/",
      canConfigure: path !== "/",
    };
  }

  const grant = await folderGrantForPath(user, path);
  if (grant.blocked) {
    // Non-members learn nothing about an isolated subtree.
    return {
      path,
      exists: false,
      ownerId: null,
      ownerName: null,
      dedication: null,
      isolated: false,
      insideIsolated: false,
      level: null,
      canUpload: false,
      canManage: false,
      canConfigure: false,
    };
  }
  const canUpload = !grant.governed || (!!grant.level && RANK[grant.level] >= RANK.EDITOR);

  let canManage = false;
  if (path !== "/") {
    if (grant.level && RANK[grant.level] >= RANK.ADMIN) {
      canManage = true;
    } else if (!grant.governed) {
      // Legacy folder (no Folder rows): manageable only by someone who owns
      // every live file inside it.
      canManage = await ownsWholeSubtree(user.id, path);
    }
  }

  // Owner of a legacy folder (no row yet) may configure it once it gets a row.
  const canConfigure =
    path !== "/" && (folder ? folder.ownerId === user.id : canManage);

  return { ...base, level: grant.level, canUpload, canManage, canConfigure };
}

/** True when the subtree has files and every live one is owned by `userId`. */
async function ownsWholeSubtree(userId: string, path: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ total: bigint; mine: bigint }[]>`
    SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE f."ownerId" = ${userId}) AS mine
    FROM "file" f
    WHERE f."deletedAt" IS NULL
      AND (f."folderPath" = ${path} OR starts_with(f."folderPath", ${path + "/"}))
  `;
  const { total, mine } = rows[0] ?? { total: BigInt(0), mine: BigInt(0) };
  return total > BigInt(0) && total === mine;
}

/** Throw unless the user may place files into `path`. */
export async function assertCanUpload(user: { id: string; role: Role }, path: string) {
  const access = await getFolderAccess(user, path);
  if (!access.canUpload) {
    throw AppError.forbidden("You do not have permission to add files to this folder");
  }
  return access;
}
