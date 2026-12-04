import { beforeAll, describe, expect, it } from "vitest";
import { createFolder, shareFolder } from "@/actions/folders";
import { addGroupMember, createGroup, grantGroupRole } from "@/actions/groups";
import { grantFileRole } from "@/actions/roles";
import { createShareLink, revokeShareLink } from "@/actions/share-links";
import { setFilePassword, setMentionRestricted } from "@/actions/file-config";
import { db } from "@/lib/db";
import { listFoldersSharedWithMe, listSharedByMe, listSharedWithMe } from "@/lib/shares";
import {
  findFolderLinkFile,
  folderLinkFileWhere,
  listFolderLinkDir,
  relativeDir,
  resolveLinkDir,
} from "@/lib/share-folders";
import { actAs, createUser, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { HOUR, isoIn } from "../../../helpers/sharing-helpers";

let admin: TestUser;

beforeAll(async () => {
  admin = await createUser({ role: "ADMIN" });
});

async function groupWith(members: TestUser[], name: string) {
  actAs(admin);
  const { groupId } = expectOk(await createGroup({ name }));
  for (const m of members) expectOk(await addGroupMember({ groupId, userId: m.id }));
  return groupId;
}

describe("listSharedWithMe", () => {
  it("lists direct and group grants once per file at the highest level", async () => {
    const owner = await createUser({ name: "Olive Owner" });
    const me = await createUser();
    const groupId = await groupWith([me, owner], "Readers SWM");

    actAs(owner);
    const direct = await uploadFile({ name: "direct.txt" });
    const both = await uploadFile({ name: "both.txt" });
    const viaGroup = await uploadFile({ name: "group.txt" });
    const ownByOther = await uploadFile({ name: "not-shared.txt" });
    expectOk(await grantFileRole({ fileId: direct.id, targetUserId: me.id, role: "VIEWER" }));
    expectOk(await grantFileRole({ fileId: both.id, targetUserId: me.id, role: "VIEWER" }));
    expectOk(await grantGroupRole({ fileId: both.id, groupId, role: "EDITOR" }));
    expectOk(await grantGroupRole({ fileId: viaGroup.id, groupId, role: "VIEWER" }));

    const list = await listSharedWithMe(me.id);
    const byName = Object.fromEntries(list.map((e) => [e.displayName, e]));
    expect(Object.keys(byName).sort()).toEqual(["both.txt", "direct.txt", "group.txt"]);
    expect(byName["direct.txt"]).toMatchObject({ role: "VIEWER", viaGroup: null, owner: "Olive Owner", sharedBy: "Olive Owner", mimeType: "text/plain" });
    expect(byName["both.txt"]).toMatchObject({ role: "EDITOR", viaGroup: "Readers SWM" });
    expect(byName["group.txt"]).toMatchObject({ role: "VIEWER", viaGroup: "Readers SWM" });
    expect(typeof byName["direct.txt"].size).toBe("string");
    expect(list.map((e) => e.fileId)).not.toContain(ownByOther.id);
    // Newest share first.
    const times = list.map((e) => e.sharedAt);
    expect([...times].sort().reverse()).toEqual(times);

    // The owner is in the group too but never sees their own files.
    expect(await listSharedWithMe(owner.id)).toEqual([]);
  });

  it("leaves out expired grants and deleted or expired files", async () => {
    const owner = await createUser();
    const me = await createUser();
    actAs(owner);
    const expiredGrant = await uploadFile();
    const deleted = await uploadFile();
    const expiredFile = await uploadFile();
    const timed = await uploadFile({ name: "timed.txt" });
    for (const f of [expiredGrant, deleted, expiredFile]) {
      expectOk(await grantFileRole({ fileId: f.id, targetUserId: me.id, role: "VIEWER" }));
    }
    const until = isoIn(HOUR);
    expectOk(await grantFileRole({ fileId: timed.id, targetUserId: me.id, role: "VIEWER", expiresAt: until }));
    await db.filePermission.updateMany({ where: { fileId: expiredGrant.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    await db.file.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
    await db.file.update({ where: { id: expiredFile.id }, data: { expiresAt: new Date(Date.now() - 1) } });

    const list = await listSharedWithMe(me.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ displayName: "timed.txt", expiresAt: until });
  });
});

describe("listSharedByMe", () => {
  it("counts active people, groups and links per owned file", async () => {
    const owner = await createUser();
    const a = await createUser();
    const b = await createUser();
    const groupId = await groupWith([a], "Counters SBM");

    actAs(owner);
    const shared = await uploadFile({ name: "shared.txt" });
    const linkOnly = await uploadFile({ name: "link-only.txt" });
    const revokedOnly = await uploadFile({ name: "revoked-only.txt" });
    await uploadFile({ name: "untouched.txt" });

    expectOk(await grantFileRole({ fileId: shared.id, targetUserId: a.id, role: "VIEWER" }));
    expectOk(await grantFileRole({ fileId: shared.id, targetUserId: b.id, role: "EDITOR" }));
    expectOk(await grantGroupRole({ fileId: shared.id, groupId, role: "VIEWER" }));
    expectOk(await createShareLink({ kind: "FILE", fileId: shared.id }));
    const expiring = expectOk(await createShareLink({ kind: "FILE", fileId: shared.id, expiresAt: isoIn(HOUR) }));
    await db.shareLink.update({ where: { id: expiring.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expectOk(await createShareLink({ kind: "FILE", fileId: linkOnly.id }));
    const r = expectOk(await createShareLink({ kind: "FILE", fileId: revokedOnly.id }));
    expectOk(await revokeShareLink({ linkId: r.id }));

    const list = await listSharedByMe(owner.id);
    const byName = Object.fromEntries(list.map((e) => [e.displayName, e]));
    expect(Object.keys(byName).sort()).toEqual(["link-only.txt", "shared.txt"]);
    expect(byName["shared.txt"]).toMatchObject({ people: 2, groups: 1, activeLinks: 1 });
    expect(byName["link-only.txt"]).toMatchObject({ people: 0, groups: 0, activeLinks: 1 });
    expect(await listSharedByMe(a.id)).toEqual([]);
  });
});

describe("listFoldersSharedWithMe", () => {
  it("lists folder shares (direct or via group) once at the highest level", async () => {
    const owner = await createUser({ name: "Folder Fran" });
    const me = await createUser();
    const groupId = await groupWith([me], "Folder Crew");

    actAs(owner);
    expectOk(await createFolder({ parentPath: "/", name: "fswm-a" }));
    expectOk(await createFolder({ parentPath: "/", name: "fswm-b" }));
    expectOk(await createFolder({ parentPath: "/", name: "fswm-old" }));
    expectOk(await shareFolder({ path: "/fswm-a", targetType: "user", targetId: me.id, role: "VIEWER" }));
    expectOk(await shareFolder({ path: "/fswm-a", targetType: "group", targetId: groupId, role: "EDITOR" }));
    expectOk(await shareFolder({ path: "/fswm-b", targetType: "group", targetId: groupId, role: "VIEWER" }));
    expectOk(await shareFolder({ path: "/fswm-old", targetType: "user", targetId: me.id, role: "VIEWER", expiresAt: isoIn(HOUR) }));
    await db.folderPermission.updateMany({
      where: { folder: { path: "/fswm-old" } },
      data: { expiresAt: new Date(Date.now() - 1) },
    });

    const list = await listFoldersSharedWithMe(me.id);
    const byPath = Object.fromEntries(list.map((e) => [e.path, e]));
    expect(Object.keys(byPath).sort()).toEqual(["/fswm-a", "/fswm-b"]);
    expect(byPath["/fswm-a"]).toMatchObject({ name: "fswm-a", role: "EDITOR", viaGroup: "Folder Crew", owner: "Folder Fran" });
    expect(byPath["/fswm-b"]).toMatchObject({ role: "VIEWER", viaGroup: "Folder Crew", sharedBy: "Folder Fran" });
    expect(await listFoldersSharedWithMe(owner.id)).toEqual([]);
  });
});

describe("lib/share-folders", () => {
  it("keeps ?dir= inside the shared root", () => {
    expect(resolveLinkDir("/a", null)).toBe("/a");
    expect(resolveLinkDir("/a", "")).toBe("/a");
    expect(resolveLinkDir("/a", "b/c")).toBe("/a/b/c");
    expect(resolveLinkDir("/a", "..")).toBeNull();
    expect(resolveLinkDir("/a", "../ab")).toBeNull();
    expect(resolveLinkDir("/a", "b/../../etc")).toBeNull();
    expect(relativeDir("/a", "/a")).toBe("");
    expect(relativeDir("/a", "/a/b/c")).toBe("b/c");
  });

  it("lists subfolders and exposable files only", async () => {
    const owner = await createUser();
    actAs(owner);
    expectOk(await createFolder({ parentPath: "/", name: "flink" }));
    expectOk(await createFolder({ parentPath: "/flink", name: "empty-sub" }));
    const visible = await uploadFile({ name: "b-visible.txt", folderPath: "/flink" });
    const second = await uploadFile({ name: "a-visible.txt", folderPath: "/flink" });
    const locked = await uploadFile({ name: "locked.txt", folderPath: "/flink" });
    const restricted = await uploadFile({ name: "restricted.txt", folderPath: "/flink" });
    const gone = await uploadFile({ name: "gone.txt", folderPath: "/flink" });
    const expired = await uploadFile({ name: "expired.txt", folderPath: "/flink" });
    const nested = await uploadFile({ name: "nested.txt", folderPath: "/flink/docs/deep" });
    await uploadFile({ name: "outside.txt", folderPath: "/flinker" });
    expectOk(await setFilePassword({ fileId: locked.id, password: "1234" }));
    expectOk(await setMentionRestricted({ fileId: restricted.id, isMentionRestricted: true }));
    await db.file.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    await db.file.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1) } });

    const root = await listFolderLinkDir("/flink", "/flink");
    expect(root.folders).toEqual([
      { name: "docs", dir: "docs" },
      { name: "empty-sub", dir: "empty-sub" },
    ]);
    expect(root.files.map((f) => f.displayName)).toEqual(["a-visible.txt", "b-visible.txt"]);
    expect(root.files[0]).toMatchObject({ id: second.id, mimeType: "text/plain" });
    expect(typeof root.files[0].size).toBe("string");
    expect(root.truncated).toBe(false);

    const docs = await listFolderLinkDir("/flink", "/flink/docs");
    expect(docs.folders).toEqual([{ name: "deep", dir: "docs/deep" }]);
    expect(docs.files).toEqual([]);

    expect((await findFolderLinkFile("/flink", nested.id))?.id).toBe(nested.id);
    expect((await findFolderLinkFile("/flink", visible.id))?.id).toBe(visible.id);
    for (const hidden of [locked, restricted, gone, expired]) {
      expect(await findFolderLinkFile("/flink", hidden.id)).toBeNull();
    }
    const outside = await db.file.findFirstOrThrow({ where: { displayName: "outside.txt" } });
    expect(await findFolderLinkFile("/flink", outside.id)).toBeNull();

    const exact = await db.file.count({ where: folderLinkFileWhere("/flink", false) });
    const subtree = await db.file.count({ where: folderLinkFileWhere("/flink", true) });
    expect([exact, subtree]).toEqual([2, 3]);
  });
});
