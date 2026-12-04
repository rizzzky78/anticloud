import { describe, expect, it } from "vitest";
import { moveFile, renameFile, setVisibility } from "@/actions/files";
import { db } from "@/lib/db";
import { getFileMeta } from "@/lib/file-meta";
import { redis, redisKey, NS } from "@/lib/redis";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile } from "../../../helpers";
import { fileRow, grantFile } from "../../../helpers/files-core";

const epoch = async () => Number((await redis.get("search:epoch")) ?? 0);

describe("actions/files", () => {
  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    expectErr(await renameFile({ fileId: "x", displayName: "y" }), "UNAUTHORIZED");
    expectErr(await moveFile({ fileId: "x", folderPath: "/" }), "UNAUTHORIZED");
    expectErr(await setVisibility({ fileId: "x", visibility: "PUBLIC" }), "UNAUTHORIZED");
  });

  describe("renameFile", () => {
    it("renames, busts the meta cache, refreshes search and audits", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ name: "old.txt" });
      await getFileMeta(id);
      const before = await epoch();

      expect(expectOk(await renameFile({ fileId: id, displayName: "  new/name.txt " }))).toEqual({ fileId: id });
      expect((await fileRow(id)).displayName).toBe("new_name.txt");
      expect(await redis.exists(redisKey(NS.filemeta, id))).toBe(0);
      expect(await epoch()).toBeGreaterThan(before);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: "file.rename", targetId: id } });
      expect(audit).toMatchObject({ actorId: owner.id, metadata: { oldName: "old.txt", newName: "new_name.txt" } });
    });

    it("validates the payload", async () => {
      const owner = await createUser();
      actAs(owner);
      expectErr(await renameFile({ fileId: "", displayName: "a" }), "BAD_REQUEST");
      expectErr(await renameFile({ fileId: "x", displayName: "\u0000" }), "BAD_REQUEST", /Name is required/);
      expectErr(await renameFile({ fileId: "x" }), "BAD_REQUEST");
      expectErr(await renameFile(null), "BAD_REQUEST");
    });

    it("requires manage access: VIEWER/EDITOR grants FORBIDDEN, ADMIN grant ok, missing NOT_FOUND", async () => {
      const owner = await createUser();
      const viewer = await createUser();
      const editor = await createUser();
      const manager = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ name: "a.txt", visibility: "PUBLIC" });
      await grantFile(id, viewer.id, "VIEWER");
      await grantFile(id, editor.id, "EDITOR");
      await grantFile(id, manager.id, "ADMIN");

      actAs(viewer);
      expectErr(await renameFile({ fileId: id, displayName: "v" }), "FORBIDDEN");
      actAs(editor);
      expectErr(await renameFile({ fileId: id, displayName: "e" }), "FORBIDDEN");
      actAs(manager);
      expectOk(await renameFile({ fileId: id, displayName: "m.txt" }));
      expect((await fileRow(id)).displayName).toBe("m.txt");
      expectErr(await renameFile({ fileId: "missing", displayName: "x" }), "NOT_FOUND");
    });

    it("is blocked on read-only files except for SUPERADMIN", async () => {
      const owner = await createUser();
      const sa = await createUser({ role: "SUPERADMIN" });
      actAs(owner);
      const { id } = await uploadFile({ name: "ro.txt" });
      await db.file.update({ where: { id }, data: { isReadOnly: true } });
      expectErr(await renameFile({ fileId: id, displayName: "x" }), "READ_ONLY", "This file is read-only");
      actAs(sa);
      expectOk(await renameFile({ fileId: id, displayName: "sa.txt" }));
      expect((await fileRow(id)).displayName).toBe("sa.txt");
    });

    it("cannot rename a soft-deleted file", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      await db.file.update({ where: { id }, data: { deletedAt: new Date() } });
      expectErr(await renameFile({ fileId: id, displayName: "x" }), "NOT_FOUND");
    });
  });

  describe("moveFile", () => {
    it("moves to a normalised path, invalidates caches and audits", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ folderPath: "/from" });
      await getFileMeta(id);
      const before = await epoch();
      expect(expectOk(await moveFile({ fileId: id, folderPath: "to//sub/" }))).toEqual({ fileId: id });
      expect((await fileRow(id)).folderPath).toBe("/to/sub");
      expect(await redis.exists(redisKey(NS.filemeta, id))).toBe(0);
      expect(await redis.get(redisKey(NS.perm, "epoch", "f", id))).not.toBeNull();
      expect(await epoch()).toBeGreaterThan(before);
      const audit = await db.auditLog.findFirstOrThrow({ where: { action: "file.move", targetId: id } });
      expect(audit.metadata).toEqual({ oldPath: "/from", newPath: "/to/sub" });
    });

    it("rejects invalid paths and destinations the caller cannot upload to", async () => {
      const owner = await createUser();
      const folderOwner = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      expectErr(await moveFile({ fileId: id, folderPath: "/a/../b" }), "BAD_REQUEST", /Invalid folder path/);
      await db.folder.create({ data: { path: "/theirs", name: "theirs", ownerId: folderOwner.id } });
      expectErr(
        await moveFile({ fileId: id, folderPath: "/theirs/inner" }),
        "FORBIDDEN",
        "You do not have permission to add files to this folder",
      );
      expect((await fileRow(id)).folderPath).toBe("/");
    });

    it("moving into a shared folder changes who can read the file", async () => {
      const owner = await createUser();
      const member = await createUser();
      const folder = await db.folder.create({ data: { path: "/team", name: "team", ownerId: owner.id } });
      await db.folderPermission.create({ data: { folderId: folder.id, userId: member.id, role: "VIEWER" } });
      actAs(owner);
      const { id } = await uploadFile();
      const { getCachedAccess } = await import("@/lib/permissions");
      expect(await getCachedAccess({ id: member.id, role: "VIEWER" }, id)).toBeNull();
      expectOk(await moveFile({ fileId: id, folderPath: "/team" }));
      expect(await getCachedAccess({ id: member.id, role: "VIEWER" }, id)).toBe("VIEWER");
    });

    it("is blocked for read-only files and non-managers", async () => {
      const owner = await createUser();
      const editor = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      await grantFile(id, editor.id, "EDITOR");
      actAs(editor);
      expectErr(await moveFile({ fileId: id, folderPath: "/x" }), "FORBIDDEN");
      actAs(owner);
      await db.file.update({ where: { id }, data: { isReadOnly: true } });
      expectErr(await moveFile({ fileId: id, folderPath: "/x" }), "READ_ONLY");
    });
  });

  describe("setVisibility", () => {
    it("toggles visibility (even on read-only files) and re-evaluates cached access", async () => {
      const owner = await createUser();
      const reader = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      await db.file.update({ where: { id }, data: { isReadOnly: true } });
      const { getCachedAccess } = await import("@/lib/permissions");
      expect(await getCachedAccess({ id: reader.id, role: "VIEWER" }, id)).toBeNull();

      expectOk(await setVisibility({ fileId: id, visibility: "PUBLIC" }));
      expect((await fileRow(id)).visibility).toBe("PUBLIC");
      expect(await getCachedAccess({ id: reader.id, role: "VIEWER" }, id)).toBe("VIEWER");
      expect(await getCachedAccess(null, id)).toBe("GUEST");

      expectOk(await setVisibility({ fileId: id, visibility: "PRIVATE" }));
      expect(await getCachedAccess({ id: reader.id, role: "VIEWER" }, id)).toBeNull();
      expect(await db.auditLog.count({ where: { action: "file.visibility", targetId: id } })).toBe(2);
    });

    it("validates the enum and requires manage access", async () => {
      const owner = await createUser();
      const viewer = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC" });
      expectErr(await setVisibility({ fileId: id, visibility: "SECRET" }), "BAD_REQUEST");
      actAs(viewer);
      expectErr(await setVisibility({ fileId: id, visibility: "PRIVATE" }), "FORBIDDEN");
      expect((await fileRow(id)).visibility).toBe("PUBLIC");
    });

    it("global ADMIN moderates public files but cannot touch others' private ones", async () => {
      const owner = await createUser();
      const admin = await createUser({ role: "ADMIN" });
      actAs(owner);
      const pub = await uploadFile({ visibility: "PUBLIC" });
      const priv = await uploadFile();
      actAs(admin);
      expectOk(await setVisibility({ fileId: pub.id, visibility: "PRIVATE" }));
      expect((await fileRow(pub.id)).visibility).toBe("PRIVATE");
      expectErr(await setVisibility({ fileId: priv.id, visibility: "PUBLIC" }), "FORBIDDEN");
    });
  });
});
