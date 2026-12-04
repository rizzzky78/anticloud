import { describe, expect, it } from "vitest";
import {
  createFolder,
  deleteFolder,
  getFolderInfo,
  listFolderShares,
  moveFolder,
  renameFolder,
  revokeFolderShare,
  shareFolder,
} from "@/actions/folders";
import { db } from "@/lib/db";
import { getFileMeta } from "@/lib/file-meta";
import { redis, redisKey, NS } from "@/lib/redis";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile } from "../../../helpers";
import { auditCount, fileRow } from "../../../helpers/files-core";

describe("actions/folders", () => {
  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    expectErr(await getFolderInfo({ path: "/" }), "UNAUTHORIZED");
    expectErr(await createFolder({ parentPath: "/", name: "x" }), "UNAUTHORIZED");
    expectErr(await renameFolder({ path: "/a", name: "b" }), "UNAUTHORIZED");
    expectErr(await moveFolder({ path: "/a", newParentPath: "/" }), "UNAUTHORIZED");
    expectErr(await deleteFolder({ path: "/a" }), "UNAUTHORIZED");
    expectErr(await listFolderShares({ path: "/a" }), "UNAUTHORIZED");
    expectErr(await shareFolder({ path: "/a", targetType: "user", targetId: "x", role: "VIEWER" }), "UNAUTHORIZED");
    expectErr(await revokeFolderShare({ shareId: "x" }), "UNAUTHORIZED");
  });

  describe("createFolder / getFolderInfo", () => {
    it("creates an owned folder under a normalised parent and reports access", async () => {
      const owner = await createUser({ name: "Owner Name" });
      actAs(owner);
      expect(expectOk(await createFolder({ parentPath: "/", name: " Projects " }))).toEqual({ path: "/Projects" });
      expect(expectOk(await createFolder({ parentPath: "//Projects/", name: "a/b" }))).toEqual({ path: "/Projects/a_b" });
      expect(await db.folder.findUnique({ where: { path: "/Projects/a_b" } })).toMatchObject({ name: "a_b", ownerId: owner.id });
      expect(await auditCount("folder.create")).toBe(2);

      expect(expectOk(await getFolderInfo({ path: "/Projects" }))).toMatchObject({
        path: "/Projects",
        exists: true,
        ownerId: owner.id,
        ownerName: "Owner Name",
        level: "ADMIN",
        canUpload: true,
        canManage: true,
      });
      expectErr(await getFolderInfo({ path: "/a/../b" }), "BAD_REQUEST");
    });

    it("rejects duplicates, bad names and parents the caller cannot write to", async () => {
      const owner = await createUser();
      const other = await createUser();
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "dup" }));
      expectErr(await createFolder({ parentPath: "/", name: "dup" }), "CONFLICT", "A folder with this name already exists here");
      expectErr(await createFolder({ parentPath: "/", name: ".." }), "BAD_REQUEST", "Invalid folder name");
      expectErr(await createFolder({ parentPath: "/", name: "\u0001" }), "BAD_REQUEST", "Folder name is required");
      actAs(other);
      expectErr(await createFolder({ parentPath: "/dup", name: "inside" }), "FORBIDDEN");
    });
  });

  describe("renameFolder / moveFolder", () => {
    it("renames a folder subtree: folder rows and file paths follow, caches flushed", async () => {
      const owner = await createUser();
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "old" }));
      expectOk(await createFolder({ parentPath: "/old", name: "child" }));
      const top = await uploadFile({ folderPath: "/old" });
      const deep = await uploadFile({ folderPath: "/old/child/x" });
      const sibling = await uploadFile({ folderPath: "/older" });
      await getFileMeta(top.id);

      expect(expectOk(await renameFolder({ path: "/old", name: "new" }))).toEqual({ path: "/new" });
      expect((await db.folder.findMany({ orderBy: { path: "asc" }, where: { ownerId: owner.id } })).map((f) => [f.path, f.name])).toEqual([
        ["/new", "new"],
        ["/new/child", "child"],
      ]);
      expect((await fileRow(top.id)).folderPath).toBe("/new");
      expect((await fileRow(deep.id)).folderPath).toBe("/new/child/x");
      expect((await fileRow(sibling.id)).folderPath).toBe("/older");
      expect(await redis.exists(redisKey(NS.filemeta, top.id))).toBe(0);
      expect(await redis.get(redisKey(NS.perm, "epoch"))).not.toBeNull();
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: "folder.rename" } });
      expect(audit.metadata).toEqual({ from: "/old", to: "/new" });

      // Same name is a no-op.
      expect(expectOk(await renameFolder({ path: "/new", name: "new" }))).toEqual({ path: "/new" });
    });

    it("refuses occupied destinations, moving inside itself, root, and non-managers", async () => {
      const owner = await createUser();
      const other = await createUser();
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "src" }));
      expectOk(await createFolder({ parentPath: "/", name: "taken" }));
      await uploadFile({ folderPath: "/files-here" });
      expectErr(await renameFolder({ path: "/src", name: "taken" }), "CONFLICT");
      expectErr(await renameFolder({ path: "/src", name: "files-here" }), "CONFLICT");
      expectErr(await moveFolder({ path: "/src", newParentPath: "/src" }), "BAD_REQUEST", "A folder cannot be moved inside itself");
      expectErr(await deleteFolder({ path: "/" }), "BAD_REQUEST", "The root folder cannot be changed");
      actAs(other);
      expectErr(await renameFolder({ path: "/src", name: "mine" }), "FORBIDDEN", "You cannot manage this folder");
    });

    it("moves a folder under a new parent, requiring upload rights there", async () => {
      const owner = await createUser();
      const other = await createUser();
      actAs(other);
      expectOk(await createFolder({ parentPath: "/", name: "foreign" }));
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "dest" }));
      expectOk(await createFolder({ parentPath: "/", name: "mover" }));
      const f = await uploadFile({ folderPath: "/mover" });

      expectErr(await moveFolder({ path: "/mover", newParentPath: "/foreign" }), "FORBIDDEN");
      expect(expectOk(await moveFolder({ path: "/mover", newParentPath: "/dest" }))).toEqual({ path: "/dest/mover" });
      expect((await fileRow(f.id)).folderPath).toBe("/dest/mover");
      expect(await auditCount("folder.move")).toBe(1);
    });

    it("legacy folders (files only) become owned rows when their sole owner renames them", async () => {
      const owner = await createUser();
      actAs(owner);
      const f = await uploadFile({ folderPath: "/legacy/sub" });
      expectOk(await renameFolder({ path: "/legacy", name: "modern" }));
      expect(await db.folder.findUnique({ where: { path: "/modern" } })).toMatchObject({ ownerId: owner.id, name: "modern" });
      expect((await fileRow(f.id)).folderPath).toBe("/modern/sub");
    });
  });

  describe("deleteFolder", () => {
    it("trashes every live file in the subtree and removes the folder rows", async () => {
      const owner = await createUser();
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "bin" }));
      expectOk(await createFolder({ parentPath: "/bin", name: "deep" }));
      const a = await uploadFile({ folderPath: "/bin" });
      const b = await uploadFile({ folderPath: "/bin/deep" });
      const outside = await uploadFile({ folderPath: "/binary" });

      expect(expectOk(await deleteFolder({ path: "/bin" }))).toEqual({ path: "/bin", filesTrashed: 2 });
      expect((await fileRow(a.id)).deletedAt).not.toBeNull();
      expect((await fileRow(b.id)).deletedAt).not.toBeNull();
      expect((await fileRow(outside.id)).deletedAt).toBeNull();
      expect(await db.folder.count({ where: { path: { startsWith: "/bin" } } })).toBe(0);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: "folder.delete" } });
      expect(audit.metadata).toEqual({ filesTrashed: 2 });
    });

    it("requires manage access", async () => {
      const owner = await createUser();
      const other = await createUser();
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "keep" }));
      actAs(other);
      expectErr(await deleteFolder({ path: "/keep" }), "FORBIDDEN");
      expect(await db.folder.count({ where: { path: "/keep" } })).toBe(1);
    });
  });

  describe("folder sharing", () => {
    it("shares with a user (notifying them), updates role, lists and revokes", async () => {
      const owner = await createUser({ name: "Sharer" });
      const target = await createUser({ name: "Target" });
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "share-me" }));
      const f = await uploadFile({ folderPath: "/share-me" });
      const { getCachedAccess } = await import("@/lib/permissions");
      expect(await getCachedAccess({ id: target.id, role: "VIEWER" }, f.id)).toBeNull();

      expect(expectOk(await shareFolder({ path: "/share-me", targetType: "user", targetId: target.id, role: "VIEWER" }))).toEqual({ success: true });
      expect(await getCachedAccess({ id: target.id, role: "VIEWER" }, f.id)).toBe("VIEWER");
      const note = await db.notification.findFirstOrThrow({ where: { userId: target.id } });
      expect(note).toMatchObject({ type: "SHARE", message: 'Sharer shared the folder "share-me" with you as Viewer.' });

      // Re-sharing with the same role does not notify again; a role change does.
      expectOk(await shareFolder({ path: "/share-me", targetType: "user", targetId: target.id, role: "VIEWER" }));
      expect(await db.notification.count({ where: { userId: target.id } })).toBe(1);
      expectOk(await shareFolder({ path: "/share-me", targetType: "user", targetId: target.id, role: "EDITOR" }));
      expect(await db.notification.count({ where: { userId: target.id } })).toBe(2);
      expect(await getCachedAccess({ id: target.id, role: "VIEWER" }, f.id)).toBe("EDITOR");

      const shares = expectOk(await listFolderShares({ path: "/share-me" }));
      expect(shares).toEqual([
        expect.objectContaining({ kind: "user", targetId: target.id, name: "Target", role: "EDITOR", grantedBy: "Sharer", expiresAt: null }),
      ]);
      expect(shares[0].detail).toBe(`@${target.username}`);

      actAs(target);
      expectErr(await listFolderShares({ path: "/share-me" }), "FORBIDDEN");
      expectErr(await revokeFolderShare({ shareId: shares[0].id }), "FORBIDDEN");

      actAs(owner);
      expect(expectOk(await revokeFolderShare({ shareId: shares[0].id }))).toEqual({ success: true });
      expect(await getCachedAccess({ id: target.id, role: "VIEWER" }, f.id)).toBeNull();
      expectErr(await revokeFolderShare({ shareId: shares[0].id }), "NOT_FOUND", "Share not found");
      expect(await auditCount("folder.unshare")).toBe(1);
    });

    it("shares with a group, notifying members except the sharer", async () => {
      const owner = await createUser();
      const m1 = await createUser();
      const group = await db.group.create({
        data: { name: `team-${Date.now()}`, members: { create: [{ userId: m1.id }, { userId: owner.id }] } },
      });
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "grp" }));
      expectOk(await shareFolder({ path: "/grp", targetType: "group", targetId: group.id, role: "ADMIN" }));
      expect(await db.notification.findFirstOrThrow({ where: { userId: m1.id } })).toMatchObject({
        message: expect.stringContaining(`with ${group.name} as Manager`),
      });
      expect(await db.notification.count({ where: { userId: owner.id } })).toBe(0);
      const [share] = expectOk(await listFolderShares({ path: "/grp" }));
      expect(share).toMatchObject({ kind: "group", targetId: group.id, detail: "2 members", role: "ADMIN" });
      // Group managers can now manage the folder.
      actAs(m1);
      expect(expectOk(await getFolderInfo({ path: "/grp" })).canManage).toBe(true);
    });

    it("validates targets, roles and expiry", async () => {
      const owner = await createUser();
      const target = await createUser();
      actAs(owner);
      expectOk(await createFolder({ parentPath: "/", name: "v" }));
      const base = { path: "/v", targetType: "user", targetId: target.id, role: "VIEWER" };
      expectErr(await shareFolder({ ...base, targetId: owner.id }), "BAD_REQUEST", "You cannot share with yourself");
      expectErr(await shareFolder({ ...base, targetId: "missing" }), "NOT_FOUND", "User not found");
      expectErr(await shareFolder({ ...base, targetType: "group", targetId: "missing" }), "NOT_FOUND", "Group not found");
      expectErr(await shareFolder({ ...base, role: "SUPERADMIN" }), "BAD_REQUEST");
      expectErr(await shareFolder({ ...base, expiresAt: new Date(Date.now() - 1000).toISOString() }), "BAD_REQUEST", /Expiry must be in the future/);
      const at = new Date(Date.now() + 86_400_000).toISOString();
      expectOk(await shareFolder({ ...base, expiresAt: at }));
      expect(expectOk(await listFolderShares({ path: "/v" }))[0].expiresAt).toBe(at);
    });

    it("sharing a legacy folder creates its row; listing a manageable rowless folder is empty", async () => {
      const owner = await createUser();
      const target = await createUser();
      actAs(owner);
      await uploadFile({ folderPath: "/rowless" });
      expect(expectOk(await listFolderShares({ path: "/rowless" }))).toEqual([]);
      expectOk(await shareFolder({ path: "/rowless", targetType: "user", targetId: target.id, role: "VIEWER" }));
      expect(await db.folder.findUnique({ where: { path: "/rowless" } })).toMatchObject({ ownerId: owner.id });
    });
  });
});
