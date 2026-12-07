import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { assertCanUpload, folderGrantForPath, getFolderAccess, isIsolatedPath } from "@/lib/folders";
import { assertEditAccess, assertNotReadOnly, assertWriteAccess } from "@/lib/file-access";
import { AppError } from "@/lib/result";
import { actAs, createUser, uploadFile } from "../../../helpers";
import { grantFile } from "../../../helpers/files-core";

async function folder(path: string, ownerId: string | null) {
  return db.folder.create({ data: { path, name: path.split("/").pop()!, ownerId } });
}

describe("lib/folders", () => {
  it("root and ungoverned paths are an open namespace", async () => {
    const user = await createUser();
    const u = { id: user.id, role: "VIEWER" as const };
    expect(await folderGrantForPath(u, "/")).toEqual({ level: null, earliestExpiry: null, governed: false, blocked: false });
    expect(await folderGrantForPath(u, "/free/zone")).toEqual({ level: null, earliestExpiry: null, governed: false, blocked: false });

    const root = await getFolderAccess(u, "/");
    expect(root).toMatchObject({ path: "/", exists: false, canUpload: true, canManage: false, level: null });
    await expect(assertCanUpload(u, "/free/zone")).resolves.toMatchObject({ canUpload: true });
  });

  it("folder owners hold ADMIN over the whole subtree; strangers cannot upload", async () => {
    const owner = await createUser({ name: "Folder Owner" });
    const stranger = await createUser();
    await folder("/team", owner.id);

    const o = { id: owner.id, role: "VIEWER" as const };
    const s = { id: stranger.id, role: "VIEWER" as const };
    expect(await folderGrantForPath(o, "/team/deep/er")).toMatchObject({ level: "ADMIN", governed: true });
    expect(await getFolderAccess(o, "/team")).toMatchObject({
      exists: true,
      ownerId: owner.id,
      ownerName: "Folder Owner",
      level: "ADMIN",
      canUpload: true,
      canManage: true,
    });

    expect(await folderGrantForPath(s, "/team/sub")).toMatchObject({ level: null, governed: true });
    expect(await getFolderAccess(s, "/team/sub")).toMatchObject({ exists: false, canUpload: false, canManage: false });
    const err = await assertCanUpload(s, "/team").catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("FORBIDDEN");
    expect(err.message).toBe("You do not have permission to add files to this folder");
  });

  it("folder shares cascade, the highest wins, expired ones are ignored, guests are clamped", async () => {
    const owner = await createUser();
    const editor = await createUser();
    const guest = await createUser({ role: "GUEST" });
    const team = await folder("/shared", owner.id);
    const sub = await folder("/shared/sub", owner.id);
    const soon = new Date(Date.now() + 60_000);
    await db.folderPermission.create({ data: { folderId: team.id, userId: editor.id, role: "VIEWER" } });
    await db.folderPermission.create({ data: { folderId: sub.id, userId: editor.id, role: "EDITOR", expiresAt: soon } });
    await db.folderPermission.create({
      data: { folderId: team.id, userId: guest.id, role: "ADMIN" },
    });
    await db.folderPermission.create({
      data: { folderId: sub.id, userId: guest.id, role: "SUPERADMIN", expiresAt: new Date(Date.now() - 1000) },
    });

    const e = { id: editor.id, role: "VIEWER" as const };
    expect(await folderGrantForPath(e, "/shared")).toEqual({ level: "VIEWER", earliestExpiry: null, governed: true, blocked: false });
    expect(await folderGrantForPath(e, "/shared/sub/x")).toEqual({ level: "EDITOR", earliestExpiry: soon, governed: true, blocked: false });
    expect(await getFolderAccess(e, "/shared")).toMatchObject({ canUpload: false, canManage: false });
    expect(await getFolderAccess(e, "/shared/sub")).toMatchObject({ canUpload: true, canManage: false });

    const g = { id: guest.id, role: "GUEST" as const };
    expect((await folderGrantForPath(g, "/shared/sub")).level).toBe("VIEWER");
    expect(await getFolderAccess(g, "/shared")).toMatchObject({ canUpload: false, canManage: false });
  });

  it("group folder shares apply to members; SUPERADMIN always can, except managing root", async () => {
    const owner = await createUser();
    const member = await createUser();
    const admin = await createUser({ role: "SUPERADMIN" });
    const f = await folder("/grp", owner.id);
    const group = await db.group.create({ data: { name: `g-${Date.now()}`, members: { create: { userId: member.id } } } });
    await db.folderPermission.create({ data: { folderId: f.id, groupId: group.id, role: "ADMIN" } });

    expect(await getFolderAccess({ id: member.id, role: "VIEWER" }, "/grp")).toMatchObject({ level: "ADMIN", canManage: true });
    const sa = { id: admin.id, role: "SUPERADMIN" as const };
    expect(await getFolderAccess(sa, "/grp")).toMatchObject({ level: "SUPERADMIN", canUpload: true, canManage: true });
    expect(await getFolderAccess(sa, "/")).toMatchObject({ canUpload: true, canManage: false });
  });

  it("legacy folders (no rows) are manageable only by someone owning every live file in them", async () => {
    const a = await createUser();
    const b = await createUser();
    const ua = { id: a.id, role: "VIEWER" as const };
    expect((await getFolderAccess(ua, "/legacy")).canManage).toBe(false); // empty

    actAs(a);
    await uploadFile({ folderPath: "/legacy" });
    await uploadFile({ folderPath: "/legacy/nested" });
    expect((await getFolderAccess(ua, "/legacy")).canManage).toBe(true);

    actAs(b);
    const foreign = await uploadFile({ folderPath: "/legacy/nested" });
    expect((await getFolderAccess(ua, "/legacy")).canManage).toBe(false);
    // A trashed foreign file no longer counts.
    await db.file.update({ where: { id: foreign.id }, data: { deletedAt: new Date() } });
    expect((await getFolderAccess(ua, "/legacy")).canManage).toBe(true);
  });
});

describe("lib/file-access", () => {
  it("assertWriteAccess: owner and SUPERADMIN pass; VIEWER/EDITOR grants and strangers are FORBIDDEN", async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const editor = await createUser();
    const manager = await createUser();
    const sa = await createUser({ role: "SUPERADMIN" });
    actAs(owner);
    const { id } = await uploadFile();
    await grantFile(id, viewer.id, "VIEWER");
    await grantFile(id, editor.id, "EDITOR");
    await grantFile(id, manager.id, "ADMIN");

    expect((await assertWriteAccess({ id: owner.id, role: "VIEWER" }, id)).id).toBe(id);
    expect((await assertWriteAccess({ id: sa.id, role: "SUPERADMIN" }, id)).id).toBe(id);
    expect((await assertWriteAccess({ id: manager.id, role: "VIEWER" }, id)).id).toBe(id);
    await expect(assertWriteAccess({ id: viewer.id, role: "VIEWER" }, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(assertWriteAccess({ id: editor.id, role: "VIEWER" }, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Missing role defaults to GUEST.
    await expect(assertWriteAccess({ id: viewer.id }, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(assertWriteAccess({ id: owner.id }, "nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("assertWriteAccess hides soft-deleted files unless allowSoftDeleted", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile();
    await db.file.update({ where: { id }, data: { deletedAt: new Date() } });
    await expect(assertWriteAccess({ id: owner.id, role: "VIEWER" }, id)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "File not found",
    });
    expect((await assertWriteAccess({ id: owner.id, role: "VIEWER" }, id, { allowSoftDeleted: true })).id).toBe(id);
  });

  it("assertEditAccess requires EDITOR or higher and a live file", async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const editor = await createUser();
    const guest = await createUser({ role: "GUEST" });
    actAs(owner);
    const { id } = await uploadFile({ visibility: "PUBLIC" });
    await grantFile(id, editor.id, "EDITOR");
    await grantFile(id, guest.id, "EDITOR");

    expect((await assertEditAccess({ id: editor.id, role: "VIEWER" }, id)).id).toBe(id);
    expect((await assertEditAccess({ id: owner.id, role: "VIEWER" }, id)).id).toBe(id);
    // Public visibility only confers VIEWER; GUEST accounts are clamped to VIEWER.
    await expect(assertEditAccess({ id: viewer.id, role: "VIEWER" }, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(assertEditAccess({ id: guest.id, role: "GUEST" }, id)).rejects.toMatchObject({ code: "FORBIDDEN" });

    await db.file.update({ where: { id }, data: { deletedAt: new Date() } });
    await expect(assertEditAccess({ id: owner.id, role: "VIEWER" }, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("assertNotReadOnly blocks everyone but SUPERADMIN on read-only files", () => {
    expect(() => assertNotReadOnly({ isReadOnly: false }, "VIEWER")).not.toThrow();
    expect(() => assertNotReadOnly({ isReadOnly: true }, "SUPERADMIN")).not.toThrow();
    for (const role of ["ADMIN", "VIEWER", null, undefined]) {
      try {
        assertNotReadOnly({ isReadOnly: true }, role);
        throw new Error("expected READ_ONLY");
      } catch (err) {
        expect(err).toMatchObject({ code: "READ_ONLY", status: 423, message: "This file is read-only" });
      }
    }
  });

  it("isolated folders block non-members on the whole subtree; members and SUPERADMIN pass", async () => {
    const owner = await createUser();
    const dedicated = await createUser();
    const sharee = await createUser();
    const stranger = await createUser();
    const admin = await createUser({ role: "SUPERADMIN" });
    const vault = await db.folder.create({
      data: { path: "/vault", name: "vault", ownerId: owner.id, isolated: true, dedicatedUserId: dedicated.id, dedicatedRole: "VIEWER" },
    });
    await db.folderPermission.create({ data: { folderId: vault.id, userId: sharee.id, role: "EDITOR" } });
    await db.folderPermission.create({
      data: { folderId: vault.id, userId: stranger.id, role: "ADMIN", expiresAt: new Date(Date.now() - 1000) },
    });

    expect(await isIsolatedPath("/vault/deep/er")).toBe(true);
    expect(await isIsolatedPath("/vaulted")).toBe(false);
    expect(await isIsolatedPath("/")).toBe(false);

    const s = { id: stranger.id, role: "ADMIN" as const };
    // An expired share does not count as membership; a global ADMIN role does not bypass isolation.
    expect(await folderGrantForPath(s, "/vault/deep")).toEqual({ level: null, earliestExpiry: null, governed: true, blocked: true });
    expect(await getFolderAccess(s, "/vault")).toMatchObject({ exists: false, ownerId: null, isolated: false, level: null, canUpload: false });
    const err = await assertCanUpload(s, "/vault/deep").catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("FORBIDDEN");

    expect(await folderGrantForPath({ id: owner.id, role: "VIEWER" }, "/vault/x")).toMatchObject({ level: "ADMIN", blocked: false });
    expect(await folderGrantForPath({ id: dedicated.id, role: "VIEWER" }, "/vault/x")).toMatchObject({ level: "VIEWER", blocked: false });
    expect(await folderGrantForPath({ id: sharee.id, role: "VIEWER" }, "/vault/x")).toMatchObject({ level: "EDITOR", blocked: false });
    expect(await folderGrantForPath({ id: admin.id, role: "SUPERADMIN" }, "/vault/x")).toMatchObject({ blocked: false });
    expect(await folderGrantForPath(s, "/vaulted")).toMatchObject({ blocked: false, governed: false });
  });
});
