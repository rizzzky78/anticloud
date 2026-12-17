"use server";

import { z } from "zod";
import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { delByPrefix } from "@/lib/cache";
import { redisKey, NS } from "@/lib/redis";
import {
  accessibleFilesSql,
  getCachedAccess,
  hasMinimumLevel,
  invalidatePermCache,
} from "@/lib/permissions";
import { invalidateUserSearchCache } from "@/lib/search";
import { recordAudit } from "@/lib/audit";
import { notify } from "@/lib/notify";
import {
  displayNameSchema,
  folderPathSchema,
  sanitizeDisplayName,
  splitExtension,
  UPLOAD_CONFLICT_BATCH,
} from "@/lib/paths";
import { queueDriveSyncSubtree } from "@/lib/google-drive";
import { listUserFolderPaths } from "@/lib/file-list";
import {
  assertCanUpload,
  folderName,
  getFolderAccess,
  parentPath,
  type FolderAccess,
} from "@/lib/folders";

type SessionUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>["user"];

async function requireSession() {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();
  return session;
}

function asAccessUser(user: SessionUser) {
  return { id: user.id, role: user.role as Role };
}

const pathInput = z.object({ path: folderPathSchema });

const folderNameSchema = z
  .string()
  .max(256)
  .transform((v) => sanitizeDisplayName(v).slice(0, 128))
  .pipe(
    z
      .string()
      .min(1, "Folder name is required")
      .refine((v) => v !== "." && v !== "..", "Invalid folder name"),
  );

/** Everything below `path` moved, renamed or deleted: flush derived caches. */
async function afterTreeChange() {
  await invalidatePermCache(null, null);
  await delByPrefix(redisKey(NS.filemeta, ""));
  await invalidateUserSearchCache();
}

/** Throw unless the user may rename/move/delete/share `path`. */
async function requireFolderManager(user: SessionUser, path: string): Promise<FolderAccess> {
  if (path === "/") throw AppError.badRequest("The root folder cannot be changed");
  const access = await getFolderAccess(asAccessUser(user), path);
  if (!access.canManage) throw AppError.forbidden("You cannot manage this folder");
  return access;
}

/**
 * Make sure a Folder row exists for a manageable legacy folder (one derived
 * only from file paths), owned by the caller, so it can carry shares.
 */
async function ensureFolderRow(path: string, ownerId: string) {
  return db.folder.upsert({
    where: { path },
    update: {},
    create: { path, name: folderName(path), ownerId },
  });
}

/** True if any folder row or live file already occupies `path` or below. */
async function pathOccupied(path: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ taken: boolean }[]>`
    SELECT (
      EXISTS (SELECT 1 FROM folder WHERE path = ${path} OR starts_with(path, ${path + "/"}))
      OR EXISTS (
        SELECT 1 FROM "file"
        WHERE "deletedAt" IS NULL
          AND ("folderPath" = ${path} OR starts_with("folderPath", ${path + "/"}))
      )
    ) AS taken
  `;
  return rows[0]?.taken ?? false;
}

// ─── Queries ─────────────────────────────────────────────────────────────────

export type FolderInfo = FolderAccess;

/** What the caller may do with a folder (drives the folder toolbar). */
export const getFolderInfo = safeAction(async (payload: unknown): Promise<FolderInfo> => {
  const session = await requireSession();
  const { path } = pathInput.parse(payload);
  return getFolderAccess(asAccessUser(session.user), path);
});

/**
 * Every folder the caller can see, ancestors included, sorted — the choices
 * offered by the upload destination picker. Cached per user (search epoch).
 */
export const listFolderTargets = safeAction(async (): Promise<string[]> => {
  const session = await requireSession();
  const paths = await listUserFolderPaths({ id: session.user.id, role: session.user.role as string });
  const all = new Set<string>(["/"]);
  for (const p of paths) {
    let running = "";
    for (const seg of p.split("/").filter(Boolean)) {
      running += "/" + seg;
      all.add(running);
    }
  }
  return [...all].sort((a, b) => a.localeCompare(b));
});

export interface UploadTargetCheck {
  path: string;
  /** The caller may upload here (or, for a new folder, create it here). */
  ok: boolean;
  /** Why not, or a heads-up (e.g. the folder is isolated). */
  message: string | null;
  /** `newName` was given: the folder would be created by the upload. */
  willCreate: boolean;
  isolated: boolean;
  dedicatedTo: string | null;
}

/**
 * Validate an upload destination before the upload starts: an existing path,
 * or `newName` to be created inside `path`. Never creates anything.
 */
export const checkUploadTarget = safeAction(async (payload: unknown): Promise<UploadTargetCheck> => {
  const session = await requireSession();
  const { path, newName } = z
    .object({ path: folderPathSchema, newName: folderNameSchema.optional() })
    .parse(payload);
  const user = asAccessUser(session.user);
  const access = await getFolderAccess(user, path);
  const flags = {
    isolated: access.isolated || access.insideIsolated,
    dedicatedTo: access.dedication?.name ?? null,
  };

  if (!newName) {
    return {
      path,
      ok: access.canUpload,
      message: access.canUpload
        ? null
        : "You don't have permission to add files to this folder",
      willCreate: false,
      ...flags,
    };
  }

  const target = path === "/" ? `/${newName}` : `${path}/${newName}`;
  if (!access.canUpload) {
    return {
      path: target,
      ok: false,
      message: "You can't create folders here",
      willCreate: true,
      ...flags,
    };
  }
  const existing = await db.folder.findUnique({ where: { path: target }, select: { id: true } });
  if (existing) {
    return {
      path: target,
      ok: false,
      message: "A folder with this name already exists here",
      willCreate: true,
      ...flags,
    };
  }
  return { path: target, ok: true, message: null, willCreate: true, ...flags };
});

export interface UploadConflict {
  /** Index into the request's `entries`. */
  index: number;
  /** Stored name the upload would get (sanitized like the upload route does). */
  name: string;
  folderPath: string;
  /** Newest visible live file with that exact name in that folder. */
  fileId: string;
  /** The caller may upload a new version of it (editor+, not read-only). */
  canReplace: boolean;
  /** Visible names in the folder shaped like `base (n).ext`, for "keep both". */
  taken: string[];
}

const conflictInput = z.object({
  entries: z
    .array(z.object({ folderPath: folderPathSchema, name: displayNameSchema }))
    .min(1)
    .max(UPLOAD_CONFLICT_BATCH),
});

/** Escape LIKE wildcards so a file name only ever matches itself. */
const likeLiteral = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Before an upload starts: which entries would land next to a file of the
 * exact same name the caller can see. Names of files the caller cannot see
 * are never revealed (and never block an upload).
 * ponytail: advisory, not a lock. Two uploads racing past the check can still
 * create same-named files, which the schema allows.
 */
export const findUploadConflicts = safeAction(async (payload: unknown): Promise<UploadConflict[]> => {
  const session = await requireSession();
  const { entries } = conflictInput.parse(payload);
  const user = { id: session.user.id, role: session.user.role as string };

  const rows = await db.$queryRaw<
    { id: string; folder_path: string; display_name: string; is_read_only: boolean }[]
  >`
    SELECT DISTINCT ON (f."folderPath", f."displayName")
      f.id, f."folderPath" AS folder_path, f."displayName" AS display_name, f."isReadOnly" AS is_read_only
    FROM "file" f
    JOIN unnest(${entries.map((e) => e.folderPath)}::text[], ${entries.map((e) => e.name)}::text[])
      AS c(folder_path, display_name)
      ON f."folderPath" = c.folder_path AND f."displayName" = c.display_name
    WHERE ${accessibleFilesSql(user)}
    ORDER BY f."folderPath", f."displayName", f."createdAt" DESC
  `;
  if (rows.length === 0) return [];

  const takenRows = await db.$queryRaw<{ folder_path: string; display_name: string }[]>`
    SELECT f."folderPath" AS folder_path, f."displayName" AS display_name
    FROM "file" f
    JOIN unnest(
      ${rows.map((r) => r.folder_path)}::text[],
      ${rows.map((r) => {
        const { base, ext } = splitExtension(r.display_name);
        return `${likeLiteral(base)} (%)${likeLiteral(ext)}`;
      })}::text[]
    ) AS c(folder_path, pattern)
      ON f."folderPath" = c.folder_path AND f."displayName" LIKE c.pattern
    WHERE ${accessibleFilesSql(user)}
  `;
  const takenByFolder = new Map<string, string[]>();
  for (const t of takenRows) {
    const list = takenByFolder.get(t.folder_path) ?? [];
    list.push(t.display_name);
    takenByFolder.set(t.folder_path, list);
  }

  const accessUser = asAccessUser(session.user);
  const isSuperadmin = accessUser.role === "SUPERADMIN";
  const replaceable = new Map(
    await Promise.all(
      rows.map(async (r) => {
        const level = await getCachedAccess(accessUser, r.id);
        const ok = !!level && hasMinimumLevel(level, "EDITOR") && (!r.is_read_only || isSuperadmin);
        return [`${r.folder_path}\u0000${r.display_name}`, { id: r.id, ok }] as const;
      }),
    ),
  );

  const conflicts: UploadConflict[] = [];
  entries.forEach((e, index) => {
    const hit = replaceable.get(`${e.folderPath}\u0000${e.name}`);
    if (!hit) return;
    conflicts.push({
      index,
      name: e.name,
      folderPath: e.folderPath,
      fileId: hit.id,
      canReplace: hit.ok,
      taken: takenByFolder.get(e.folderPath) ?? [],
    });
  });
  return conflicts;
});

// ─── Create / rename / move / delete ─────────────────────────────────────────

const dedicationRoleSchema = z.enum(["VIEWER", "EDITOR", "ADMIN"]);

/** Dedication / isolation settings, as sent by the folder dialogs. */
const dedicationSchema = z.object({
  target: z
    .object({ type: z.enum(["user", "group"]), id: z.string().min(1).max(64) })
    .nullable(),
  role: dedicationRoleSchema.default("EDITOR"),
  isolated: z.boolean().default(false),
});
type DedicationInput = z.infer<typeof dedicationSchema>;

/** Validate the dedication target and return the Folder columns to write. */
async function resolveDedication(input: DedicationInput, actorId: string) {
  if (!input.target) {
    return {
      data: { dedicatedUserId: null, dedicatedGroupId: null, dedicatedRole: input.role, isolated: input.isolated },
      label: null as string | null,
      recipients: [] as string[],
    };
  }
  if (input.target.type === "user") {
    const user = await db.user.findUnique({
      where: { id: input.target.id },
      select: { id: true, name: true },
    });
    if (!user) throw AppError.notFound("User not found");
    return {
      data: { dedicatedUserId: user.id, dedicatedGroupId: null, dedicatedRole: input.role, isolated: input.isolated },
      label: user.name,
      recipients: user.id === actorId ? [] : [user.id],
    };
  }
  const group = await db.group.findUnique({
    where: { id: input.target.id },
    select: { id: true, name: true, members: { select: { userId: true }, take: 500 } },
  });
  if (!group) throw AppError.notFound("Group not found");
  return {
    data: { dedicatedUserId: null, dedicatedGroupId: group.id, dedicatedRole: input.role, isolated: input.isolated },
    label: group.name,
    recipients: group.members.map((m) => m.userId).filter((id) => id !== actorId),
  };
}

async function notifyDedication(actorName: string, folderName: string, recipients: string[], role: string) {
  if (recipients.length === 0) return;
  await notify(recipients, {
    type: "SHARE",
    message: `${actorName} assigned you the dedicated folder "${folderName}" as ${
      SHARE_LABEL[role as keyof typeof SHARE_LABEL] ?? role
    }.`,
  });
}

export const createFolder = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  const { parentPath: parent, name, dedication } = z
    .object({
      parentPath: folderPathSchema,
      name: folderNameSchema,
      dedication: dedicationSchema.optional(),
    })
    .parse(payload);

  await assertCanUpload(asAccessUser(session.user), parent);
  const path = parent === "/" ? `/${name}` : `${parent}/${name}`;

  const existing = await db.folder.findUnique({ where: { path }, select: { id: true } });
  if (existing) throw AppError.conflict("A folder with this name already exists here");

  const resolved = dedication ? await resolveDedication(dedication, session.user.id) : null;
  await db.folder.create({
    data: { path, name, ownerId: session.user.id, ...(resolved?.data ?? {}) },
  });
  // Folder lists are cached under the search epoch; dedication changes access.
  await invalidateUserSearchCache();
  if (resolved && (resolved.label || resolved.data.isolated)) await invalidatePermCache(null, null);
  await recordAudit({
    actorId: session.user.id,
    action: "folder.create",
    targetType: "folder",
    targetId: path,
    metadata: resolved
      ? { dedicatedTo: resolved.label, role: resolved.data.dedicatedRole, isolated: resolved.data.isolated }
      : undefined,
  });
  if (resolved) {
    await notifyDedication(session.user.name, name, resolved.recipients, resolved.data.dedicatedRole);
  }
  return { path };
});

/**
 * Change a folder's dedication and isolation. Only the folder's owner or a
 * superadmin may do this — managers granted through a share may not.
 */
export const configureFolder = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  const { path, ...settings } = dedicationSchema
    .extend({ path: folderPathSchema })
    .parse(payload);
  if (path === "/") throw AppError.badRequest("The root folder cannot be changed");

  const access = await getFolderAccess(asAccessUser(session.user), path);
  if (!access.canConfigure) {
    throw AppError.forbidden("Only the folder owner can change its dedicated settings");
  }
  const folder = access.exists
    ? await db.folder.findUniqueOrThrow({
        where: { path },
        select: { id: true, name: true, dedicatedUserId: true, dedicatedGroupId: true },
      })
    : await ensureFolderRow(path, session.user.id);

  const resolved = await resolveDedication(settings, session.user.id);
  await db.folder.update({ where: { id: folder.id }, data: resolved.data });

  await invalidatePermCache(null, null);
  await invalidateUserSearchCache();

  // Notify only people newly assigned.
  const targetChanged =
    resolved.data.dedicatedUserId !== folder.dedicatedUserId ||
    resolved.data.dedicatedGroupId !== folder.dedicatedGroupId;
  if (targetChanged) {
    await notifyDedication(session.user.name, folder.name, resolved.recipients, resolved.data.dedicatedRole);
  }

  await recordAudit({
    actorId: session.user.id,
    action: "folder.configure",
    targetType: "folder",
    targetId: path,
    metadata: {
      dedicatedTo: resolved.label,
      targetType: settings.target?.type ?? null,
      role: resolved.data.dedicatedRole,
      isolated: resolved.data.isolated,
    },
  });
  return { success: true };
});

async function relocate(user: SessionUser, from: string, to: string, action: string) {
  if (to === from) return { path: from };
  if (to.startsWith(from + "/")) {
    throw AppError.badRequest("A folder cannot be moved inside itself");
  }
  if (await pathOccupied(to)) {
    throw AppError.conflict("A folder or files already exist at the destination");
  }

  const access = await requireFolderManager(user, from);
  if (!access.exists) await ensureFolderRow(from, user.id);

  const oldLength = from.length;
  await db.$transaction([
    db.$executeRaw`
      UPDATE folder
      SET path = ${to} || substr(path, ${oldLength + 1}), "updatedAt" = NOW()
      WHERE path = ${from} OR starts_with(path, ${from + "/"})
    `,
    db.$executeRaw`
      UPDATE folder SET name = ${folderName(to)} WHERE path = ${to}
    `,
    db.$executeRaw`
      UPDATE "file"
      SET "folderPath" = ${to} || substr("folderPath", ${oldLength + 1})
      WHERE "folderPath" = ${from} OR starts_with("folderPath", ${from + "/"})
    `,
  ]);

  await afterTreeChange();
  await queueDriveSyncSubtree(to);
  await recordAudit({
    actorId: user.id,
    action,
    targetType: "folder",
    targetId: to,
    metadata: { from, to },
  });
  return { path: to };
}

export const renameFolder = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  const { path, name } = z.object({ path: folderPathSchema, name: folderNameSchema }).parse(payload);
  const parent = parentPath(path);
  const to = parent === "/" ? `/${name}` : `${parent}/${name}`;
  return relocate(session.user, path, to, "folder.rename");
});

export const moveFolder = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  const { path, newParentPath } = z
    .object({ path: folderPathSchema, newParentPath: folderPathSchema })
    .parse(payload);

  await assertCanUpload(asAccessUser(session.user), newParentPath);
  const name = folderName(path);
  const to = newParentPath === "/" ? `/${name}` : `${newParentPath}/${name}`;
  return relocate(session.user, path, to, "folder.move");
});

/**
 * Delete a folder: every live file in its subtree goes to the recycle bin and
 * the folder rows are removed. Restored files reappear at their old path.
 */
export const deleteFolder = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  const { path } = pathInput.parse(payload);
  await requireFolderManager(session.user, path);

  const now = new Date();
  const [trashed] = await db.$transaction([
    db.$executeRaw`
      UPDATE "file" SET "deletedAt" = ${now}
      WHERE "deletedAt" IS NULL
        AND ("folderPath" = ${path} OR starts_with("folderPath", ${path + "/"}))
    `,
    db.$executeRaw`
      DELETE FROM folder WHERE path = ${path} OR starts_with(path, ${path + "/"})
    `,
  ]);

  await afterTreeChange();
  await queueDriveSyncSubtree(path);
  await recordAudit({
    actorId: session.user.id,
    action: "folder.delete",
    targetType: "folder",
    targetId: path,
    metadata: { filesTrashed: trashed },
  });
  return { path, filesTrashed: trashed };
});

// ─── Folder sharing ──────────────────────────────────────────────────────────

const shareRoleSchema = z.enum(["VIEWER", "EDITOR", "ADMIN"]);
const SHARE_LABEL: Record<z.infer<typeof shareRoleSchema>, string> = {
  VIEWER: "Viewer",
  EDITOR: "Editor",
  ADMIN: "Manager",
};

export interface FolderShareItem {
  id: string;
  kind: "user" | "group";
  targetId: string;
  name: string;
  detail: string | null;
  role: string;
  expiresAt: string | null;
  grantedBy: string | null;
}

/** Shares on a folder (anyone who can manage it). */
export const listFolderShares = safeAction(async (payload: unknown): Promise<FolderShareItem[]> => {
  const session = await requireSession();
  const { path } = pathInput.parse(payload);
  await requireFolderManager(session.user, path);

  const folder = await db.folder.findUnique({
    where: { path },
    select: {
      permissions: {
        where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        orderBy: { createdAt: "desc" },
        include: {
          user: { select: { id: true, name: true, username: true, email: true } },
          group: { select: { id: true, name: true, _count: { select: { members: true } } } },
          grantedBy: { select: { name: true } },
        },
      },
    },
  });
  if (!folder) return [];

  return folder.permissions.map((p) =>
    p.user
      ? {
          id: p.id,
          kind: "user" as const,
          targetId: p.user.id,
          name: p.user.name,
          detail: p.user.username ? `@${p.user.username}` : p.user.email,
          role: p.role,
          expiresAt: p.expiresAt?.toISOString() ?? null,
          grantedBy: p.grantedBy?.name ?? null,
        }
      : {
          id: p.id,
          kind: "group" as const,
          targetId: p.group!.id,
          name: p.group!.name,
          detail: `${p.group!._count.members} members`,
          role: p.role,
          expiresAt: p.expiresAt?.toISOString() ?? null,
          grantedBy: p.grantedBy?.name ?? null,
        },
  );
});

const shareFolderSchema = z.object({
  path: folderPathSchema,
  targetType: z.enum(["user", "group"]),
  targetId: z.string().min(1),
  role: shareRoleSchema,
  expiresAt: z.iso
    .datetime()
    .nullable()
    .optional()
    .refine((v) => v == null || new Date(v).getTime() > Date.now(), {
      message: "Expiry must be in the future",
    }),
});

/** Share a folder (and everything in it) with a user or a group. */
export const shareFolder = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  const input = shareFolderSchema.parse(payload);
  const access = await requireFolderManager(session.user, input.path);
  const folder = access.exists
    ? await db.folder.findUniqueOrThrow({ where: { path: input.path } })
    : await ensureFolderRow(input.path, session.user.id);

  const expiry = input.expiresAt ? new Date(input.expiresAt) : null;
  let recipients: string[] = [];
  let targetName: string;

  if (input.targetType === "user") {
    if (input.targetId === session.user.id) throw AppError.badRequest("You cannot share with yourself");
    const user = await db.user.findUnique({ where: { id: input.targetId }, select: { id: true, name: true } });
    if (!user) throw AppError.notFound("User not found");
    targetName = user.name;

    const existing = await db.folderPermission.findUnique({
      where: { folderId_userId: { folderId: folder.id, userId: user.id } },
      select: { role: true },
    });
    await db.folderPermission.upsert({
      where: { folderId_userId: { folderId: folder.id, userId: user.id } },
      update: { role: input.role, expiresAt: expiry, grantedById: session.user.id },
      create: {
        folderId: folder.id,
        userId: user.id,
        role: input.role,
        expiresAt: expiry,
        grantedById: session.user.id,
      },
    });
    if (!existing || existing.role !== input.role) recipients = [user.id];
  } else {
    const group = await db.group.findUnique({
      where: { id: input.targetId },
      select: { id: true, name: true, members: { select: { userId: true }, take: 500 } },
    });
    if (!group) throw AppError.notFound("Group not found");
    targetName = group.name;

    const existing = await db.folderPermission.findUnique({
      where: { folderId_groupId: { folderId: folder.id, groupId: group.id } },
      select: { role: true },
    });
    await db.folderPermission.upsert({
      where: { folderId_groupId: { folderId: folder.id, groupId: group.id } },
      update: { role: input.role, expiresAt: expiry, grantedById: session.user.id },
      create: {
        folderId: folder.id,
        groupId: group.id,
        role: input.role,
        expiresAt: expiry,
        grantedById: session.user.id,
      },
    });
    if (!existing || existing.role !== input.role) {
      recipients = group.members.map((m) => m.userId).filter((id) => id !== session.user.id);
    }
  }

  await invalidatePermCache(null, null);
  await invalidateUserSearchCache();

  await notify(recipients, {
    type: "SHARE",
    message: `${session.user.name} shared the folder "${folder.name}" with ${
      input.targetType === "group" ? targetName : "you"
    } as ${SHARE_LABEL[input.role]}.`,
  });

  await recordAudit({
    actorId: session.user.id,
    action: "folder.share",
    targetType: "folder",
    targetId: input.path,
    metadata: {
      targetType: input.targetType,
      targetId: input.targetId,
      role: input.role,
      expiresAt: expiry?.toISOString() ?? null,
    },
  });
  return { success: true };
});

/** Remove one folder share. */
export const revokeFolderShare = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  const { shareId } = z.object({ shareId: z.string().min(1) }).parse(payload);

  const share = await db.folderPermission.findUnique({
    where: { id: shareId },
    select: { id: true, folder: { select: { path: true } } },
  });
  if (!share) throw AppError.notFound("Share not found");
  await requireFolderManager(session.user, share.folder.path);

  await db.folderPermission.delete({ where: { id: share.id } });
  await invalidatePermCache(null, null);
  await invalidateUserSearchCache();
  await recordAudit({
    actorId: session.user.id,
    action: "folder.unshare",
    targetType: "folder",
    targetId: share.folder.path,
    metadata: { shareId },
  });
  return { success: true };
});
