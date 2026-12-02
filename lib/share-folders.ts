import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { normalizeFolderPath } from "@/lib/paths";

/**
 * Folder share links: what an anonymous visitor may browse below the shared
 * folder. Paths in URLs are relative to the shared folder (`?dir=a/b`) so the
 * owner's full tree layout is never exposed. Password-protected and
 * mention-restricted files are left out: a folder link must not bypass a
 * per-file gate set by someone else.
 */

export const MAX_DIR_FILES = 500;
export const MAX_ZIP_FILES = 5000;

/** Files a folder link may expose under `path` (exactly, or the whole subtree). */
export function folderLinkFileWhere(path: string, subtree: boolean): Prisma.FileWhereInput {
  return {
    ...(subtree
      ? { OR: [{ folderPath: path }, { folderPath: { startsWith: `${path}/` } }] }
      : { folderPath: path }),
    deletedAt: null,
    isMentionRestricted: false,
    accessPasswordHash: null,
    AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }],
  };
}

/** Absolute path for a `?dir=` value inside `root`, or null if it escapes. */
export function resolveLinkDir(root: string, dir: string | null | undefined): string | null {
  if (!dir) return root;
  const abs = normalizeFolderPath(`${root}/${dir}`);
  if (!abs) return null;
  return abs === root || abs.startsWith(`${root}/`) ? abs : null;
}

/** `?dir=` value for an absolute path inside `root` ("" for the root). */
export function relativeDir(root: string, abs: string): string {
  return abs === root ? "" : abs.slice(root.length + 1);
}

export interface FolderLinkListing {
  folders: { name: string; dir: string }[];
  files: {
    id: string;
    displayName: string;
    mimeType: string;
    size: string;
    updatedAt: string;
  }[];
  truncated: boolean;
}

/** Immediate subfolders and files of `abs` visible through a link on `root`. */
export async function listFolderLinkDir(root: string, abs: string): Promise<FolderLinkListing> {
  const [files, nested, folderRows] = await Promise.all([
    db.file.findMany({
      where: folderLinkFileWhere(abs, false),
      orderBy: { displayName: "asc" },
      take: MAX_DIR_FILES + 1,
      select: { id: true, displayName: true, mimeType: true, size: true, updatedAt: true },
    }),
    db.file.findMany({
      where: { ...folderLinkFileWhere(abs, true), folderPath: { startsWith: `${abs}/` } },
      distinct: ["folderPath"],
      select: { folderPath: true },
      take: 5000,
    }),
    db.folder.findMany({
      where: { path: { startsWith: `${abs}/` } },
      select: { path: true },
      take: 5000,
    }),
  ]);

  const children = new Set<string>();
  for (const p of [...nested.map((n) => n.folderPath), ...folderRows.map((f) => f.path)]) {
    const name = p.slice(abs.length + 1).split("/")[0];
    if (name) children.add(name);
  }

  return {
    folders: [...children]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name, dir: relativeDir(root, `${abs}/${name}`) })),
    files: files.slice(0, MAX_DIR_FILES).map((f) => ({
      id: f.id,
      displayName: f.displayName,
      mimeType: f.mimeType,
      size: f.size.toString(),
      updatedAt: f.updatedAt.toISOString(),
    })),
    truncated: files.length > MAX_DIR_FILES,
  };
}

/** One file of a folder link's subtree, or null if it is not exposed. */
export function findFolderLinkFile(root: string, fileId: string) {
  return db.file.findFirst({ where: { id: fileId, ...folderLinkFileWhere(root, true) } });
}
