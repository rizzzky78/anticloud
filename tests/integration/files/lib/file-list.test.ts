import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import {
  getImmediateSubfolders,
  listDeletedFilesForUser,
  listFilesGrouped,
  listFilesPage,
  listRecentFiles,
  listStarredFiles,
  listUserFolderPaths,
} from "@/lib/file-list";
import { invalidateUserSearchCache } from "@/lib/search";
import { recordAudit } from "@/lib/audit";
import { actAs, createUser, uploadFile, type TestUser } from "../../../helpers";
import { grantFile, redisKeys } from "../../../helpers/files-core";

const ids = (page: { buckets: { files: { id: string }[] }[] }) => page.buckets.flatMap((b) => b.files.map((f) => f.id));
const u = (t: TestUser) => ({ id: t.id, role: t.role as string });

describe("lib/file-list", () => {
  let owner: TestUser;
  let other: TestUser;
  let admin: TestUser;
  let superadmin: TestUser;
  const files: Record<string, string> = {};

  beforeAll(async () => {
    owner = await createUser();
    other = await createUser();
    admin = await createUser({ role: "ADMIN" });
    superadmin = await createUser({ role: "SUPERADMIN" });

    actAs(owner);
    files.alpha = (await uploadFile({ name: "Alpha.txt", content: "a".repeat(30) })).id;
    files.bravo = (await uploadFile({ name: "bravo.txt", content: "b".repeat(10), folderPath: "/docs" })).id;
    files.charlie = (await uploadFile({ name: "Charlie.txt", content: "c".repeat(20), visibility: "PUBLIC", password: "pw12" })).id;
    files.restricted = (await uploadFile({ name: "restricted.txt", content: "r", visibility: "PUBLIC" })).id;
    files.trashed = (await uploadFile({ name: "trashed.txt" })).id;
    files.expired = (await uploadFile({ name: "expired.txt" })).id;
    actAs(other);
    files.foreign = (await uploadFile({ name: "foreign.txt", folderPath: "/theirs/deep" })).id;
    files.shared = (await uploadFile({ name: "shared.txt", content: "s" })).id;

    await db.file.update({ where: { id: files.restricted }, data: { isMentionRestricted: true } });
    await db.file.update({ where: { id: files.trashed }, data: { deletedAt: new Date() } });
    await db.file.update({ where: { id: files.expired }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await grantFile(files.shared, owner.id, "VIEWER");
    // An unowned private file (orphaned account) – global ADMINs manage it.
    files.orphan = (await db.file.create({
      data: { displayName: "orphan.txt", objectKey: `files/orphan/${Date.now()}`, mimeType: "text/plain", size: BigInt(1) },
    })).id;
  });

  it("scopes listings to what each caller may read", async () => {
    const anon = ids(await listFilesPage(null));
    expect(anon.sort()).toEqual([files.charlie].sort());

    const mine = ids(await listFilesPage(u(owner)));
    expect(mine.sort()).toEqual([files.alpha, files.bravo, files.charlie, files.restricted, files.shared].sort());

    const theirs = ids(await listFilesPage(u(other)));
    expect(theirs.sort()).toEqual([files.charlie, files.foreign, files.shared].sort());

    const adm = ids(await listFilesPage(u(admin)));
    expect(adm).toContain(files.orphan);
    expect(adm).not.toContain(files.alpha);

    const sa = ids(await listFilesPage(u(superadmin)));
    expect(sa).toEqual(expect.arrayContaining([files.alpha, files.foreign, files.orphan, files.restricted]));
    expect(sa).not.toContain(files.trashed);
    expect(sa).not.toContain(files.expired);
  });

  it("mention-restricted public files show only to mentioned users", async () => {
    expect(ids(await listFilesPage(u(other)))).not.toContain(files.restricted);
    await db.fileMention.create({ data: { fileId: files.restricted, mentionedUserId: other.id } });
    expect(ids(await listFilesPage(u(other)))).toContain(files.restricted);
    await db.fileMention.deleteMany({ where: { fileId: files.restricted } });
  });

  it("returns entry fields, date buckets, and the caller's star flag", async () => {
    await db.fileStar.create({ data: { userId: owner.id, fileId: files.charlie } });
    const page = await listFilesPage(u(owner), { folderPath: "/" });
    expect(page.buckets).toHaveLength(1);
    expect(page.buckets[0]).toMatchObject({ key: "today", label: "Today" });
    const charlie = page.buckets[0].files.find((f) => f.id === files.charlie)!;
    expect(charlie).toMatchObject({
      ownerId: owner.id,
      displayName: "Charlie.txt",
      mimeType: "text/plain",
      size: "20",
      visibility: "PUBLIC",
      folderPath: "/",
      hasPassword: true,
      starred: true,
      bucket: "today",
    });
    expect(page.buckets[0].files.find((f) => f.id === files.alpha)?.starred).toBe(false);
    // Anonymous rows never carry a star.
    expect((await listFilesPage(null)).buckets[0].files[0].starred).toBe(false);
  });

  it("filters by exact folder path", async () => {
    expect(ids(await listFilesPage(u(owner), { folderPath: "/docs" }))).toEqual([files.bravo]);
    expect(ids(await listFilesPage(u(other), { folderPath: "/theirs" }))).toEqual([]);
  });

  it("puts older uploads into YYYY-MM month buckets", async () => {
    await db.file.update({ where: { id: files.alpha }, data: { createdAt: new Date(Date.UTC(2023, 2, 15, 12)) } });
    const page = await listFilesPage(u(owner));
    const march = page.buckets.find((b) => b.key === "2023-03");
    expect(march).toMatchObject({ label: "March 2023" });
    expect(march?.files.map((f) => f.id)).toEqual([files.alpha]);
    // Newest first by default: the month bucket is last.
    expect(page.buckets[page.buckets.length - 1].key).toBe("2023-03");
  });

  it("sorts by name and size as one flat list", async () => {
    const byName = await listFilesPage(u(owner), { sort: "name" });
    expect(byName.buckets).toHaveLength(1);
    expect(byName.buckets[0]).toMatchObject({ key: "all", label: "By name" });
    expect(byName.buckets[0].files.map((f) => f.displayName)).toEqual([
      "Alpha.txt", "bravo.txt", "Charlie.txt", "restricted.txt", "shared.txt",
    ]);
    const desc = await listFilesPage(u(owner), { sort: "name", dir: "desc" });
    expect(desc.buckets[0].files[0].displayName).toBe("shared.txt");

    const bySize = await listFilesPage(u(owner), { sort: "size", folderPath: "/" });
    expect(bySize.buckets[0].label).toBe("By size");
    expect(bySize.buckets[0].files[0].id).toBe(files.alpha);
    const asc = await listFilesPage(u(owner), { sort: "size", dir: "asc", folderPath: "/" });
    expect(asc.buckets[0].files.at(-1)?.id).toBe(files.alpha);

    expect(await listFilesPage(u(owner), { sort: "name", folderPath: "/empty" })).toEqual({
      buckets: [],
      nextCursor: null,
      prevCursor: null,
    });
  });

  it.each(["date", "name", "size"] as const)("walks keyset pages forwards and backwards (sort=%s)", async (sort) => {
    {
      const all = ids(await listFilesPage(u(owner), { sort, pageSize: 100 }));
      const p1 = await listFilesPage(u(owner), { sort, pageSize: 2 });
      expect(p1.prevCursor).toBeNull();
      expect(p1.nextCursor).not.toBeNull();
      const p2 = await listFilesPage(u(owner), { sort, pageSize: 2, cursor: p1.nextCursor });
      const p3 = await listFilesPage(u(owner), { sort, pageSize: 2, cursor: p2.nextCursor });
      expect([...ids(p1), ...ids(p2), ...ids(p3)]).toEqual(all);
      expect(p3.nextCursor).toBeNull();
      expect(p3.prevCursor).not.toBeNull();

      const back = await listFilesPage(u(owner), { sort, pageSize: 2, before: p3.prevCursor });
      expect(ids(back)).toEqual(ids(p2));
      expect(back.nextCursor).not.toBeNull();
      const first = await listFilesPage(u(owner), { sort, pageSize: 2, before: back.prevCursor });
      expect(ids(first)).toEqual(ids(p1));
      expect(first.prevCursor).toBeNull();
    }
  });

  it("ignores malformed cursors or ones issued for another sort, and honours offset", async () => {
    const p1 = await listFilesPage(u(owner), { sort: "name", pageSize: 2 });
    const all = ids(await listFilesPage(u(owner), { sort: "name" }));
    expect(ids(await listFilesPage(u(owner), { sort: "size", pageSize: 2, cursor: p1.nextCursor }))).toEqual(
      ids(await listFilesPage(u(owner), { sort: "size", pageSize: 2 })),
    );
    expect(ids(await listFilesPage(u(owner), { sort: "name", pageSize: 2, cursor: "%%%garbage" }))).toEqual(ids(p1));
    const badSize = Buffer.from(JSON.stringify({ s: "size", d: "desc", v: "1; DROP", id: "x" })).toString("base64url");
    expect(ids(await listFilesPage(u(owner), { sort: "size", pageSize: 2, cursor: badSize }))).toHaveLength(2);
    const badDate = Buffer.from(JSON.stringify({ s: "date", d: "desc", v: "not a date", id: "x" })).toString("base64url");
    expect(ids(await listFilesPage(u(owner), { pageSize: 2, cursor: badDate }))).toHaveLength(2);

    const offset = await listFilesPage(u(owner), { sort: "name", pageSize: 2, offset: 2 });
    expect(ids(offset)).toEqual(all.slice(2, 4));
    expect(offset.prevCursor).not.toBeNull();
    expect(await listFilesGrouped(u(owner), { sort: "name", pageSize: 1 })).toHaveLength(1);
  });

  it("listDeletedFilesForUser lists restorable trash (owned or ADMIN-granted) within 30 days", async () => {
    const manager = await createUser();
    actAs(other);
    const managed = await uploadFile({ name: "managed.txt" });
    await grantFile(managed.id, manager.id, "ADMIN");
    const viewOnly = await uploadFile({ name: "view-only.txt" });
    await grantFile(viewOnly.id, manager.id, "VIEWER");
    const ancient = await uploadFile({ name: "ancient.txt" });
    const now = Date.now();
    await db.file.update({ where: { id: managed.id }, data: { deletedAt: new Date(now - 1000) } });
    await db.file.update({ where: { id: viewOnly.id }, data: { deletedAt: new Date(now - 2000) } });
    await db.file.update({ where: { id: ancient.id }, data: { deletedAt: new Date(now - 31 * 24 * 3600 * 1000) } });

    const trash = await listDeletedFilesForUser(u(manager));
    expect(trash.files.map((f) => f.id)).toEqual([managed.id]);
    expect(trash.files[0]).toMatchObject({ displayName: "managed.txt", mimeType: "text/plain", folderPath: "/" });
    expect(trash.nextCursor).toBeNull();

    const theirs = await listDeletedFilesForUser(u(other));
    expect(theirs.files.map((f) => f.id)).toEqual([managed.id, viewOnly.id]);
    // Keyset pagination on (deletedAt, id).
    const p1 = await listDeletedFilesForUser(u(other), { pageSize: 1 });
    expect(p1.files.map((f) => f.id)).toEqual([managed.id]);
    const p2 = await listDeletedFilesForUser(u(other), { pageSize: 1, cursor: p1.nextCursor });
    expect(p2.files.map((f) => f.id)).toEqual([viewOnly.id]);
    expect(p2.nextCursor).toBeNull();
    expect((await listDeletedFilesForUser(u(other), { cursor: "garbage" })).files).toHaveLength(2);
  });

  it("getImmediateSubfolders returns the direct children only", () => {
    expect(getImmediateSubfolders("/", ["/", "/a", "/a/b", "/c/d"]).sort()).toEqual(["/a", "/c"]);
    expect(getImmediateSubfolders("/a", ["/a", "/a/b/c", "/ab", "/a/x"]).sort()).toEqual(["/a/b", "/a/x"]);
    expect(getImmediateSubfolders("/a/", ["/a/b"])).toEqual(["/a/b"]);
  });

  it("listUserFolderPaths unions visible file paths and folder rows, cached under the search epoch", async () => {
    await db.folder.create({ data: { path: "/owned-empty", name: "owned-empty", ownerId: owner.id } });
    await invalidateUserSearchCache();
    const paths = await listUserFolderPaths(u(owner));
    expect(paths.sort()).toEqual(["/", "/docs", "/owned-empty"].sort());
    expect(await redisKeys(`folders:${owner.id}:*`)).toHaveLength(1);

    // A new path is invisible until the epoch is bumped (as every upload does).
    await db.file.update({ where: { id: files.bravo }, data: { folderPath: "/moved" } });
    expect((await listUserFolderPaths(u(owner))).sort()).toEqual(["/", "/docs", "/owned-empty"].sort());
    await invalidateUserSearchCache();
    expect(await listUserFolderPaths(u(owner))).toContain("/moved");
    await db.file.update({ where: { id: files.bravo }, data: { folderPath: "/docs" } });

    expect(await listUserFolderPaths(null)).toEqual(["/"]);
    expect(await listUserFolderPaths(u(superadmin))).toEqual(expect.arrayContaining(["/theirs/deep", "/owned-empty"]));
    expect(await listUserFolderPaths(u(other))).not.toContain("/owned-empty");
  });

  it("listStarredFiles returns readable starred files, newest star first", async () => {
    await db.fileStar.deleteMany();
    expect(await listStarredFiles(u(owner))).toEqual([]);
    await db.fileStar.create({ data: { userId: owner.id, fileId: files.bravo, createdAt: new Date(Date.now() - 5000) } });
    await db.fileStar.create({ data: { userId: owner.id, fileId: files.shared } });
    await db.fileStar.create({ data: { userId: owner.id, fileId: files.trashed } });
    const [bucket] = await listStarredFiles(u(owner));
    expect(bucket).toMatchObject({ key: "starred", label: "Starred" });
    expect(bucket.files.map((f) => f.id)).toEqual([files.shared, files.bravo]);
    expect(bucket.files.every((f) => f.starred)).toBe(true);
  });

  it("listRecentFiles returns files the user recently worked on, from the audit trail", async () => {
    await db.auditLog.deleteMany({ where: { actorId: owner.id } });
    expect(await listRecentFiles(u(owner))).toEqual([]);
    await recordAudit({ actorId: owner.id, action: "file.download", targetType: "file", targetId: files.shared });
    await recordAudit({ actorId: owner.id, action: "file.rename", targetType: "file", targetId: files.bravo });
    await recordAudit({ actorId: owner.id, action: "file.set_ttl", targetType: "file", targetId: files.alpha });
    await recordAudit({ actorId: owner.id, action: "file.download", targetType: "file", targetId: files.foreign });

    const [bucket] = await listRecentFiles(u(owner));
    expect(bucket).toMatchObject({ key: "recent", label: "Recent" });
    // Newest activity first; non-"work" actions and unreadable files are skipped.
    expect(bucket.files.map((f) => f.id)).toEqual([files.bravo, files.shared]);
  });
});
