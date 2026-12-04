import { beforeAll, describe, expect, it } from "vitest";
import { createFolder, shareFolder } from "@/actions/folders";
import { addGroupMember, createGroup, grantGroupRole } from "@/actions/groups";
import { grantFileRole } from "@/actions/roles";
import { setVisibility } from "@/actions/files";
import { setMentionRestricted } from "@/actions/file-config";
import { addMention } from "@/actions/mentions";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import {
  filterAccessibleFileIds,
  getCachedAccess,
  hasMinimumLevel,
  invalidatePermCache,
  requireAccess,
  requireContributor,
  resolveAccess,
} from "@/lib/permissions";
import { withPermission } from "@/lib/with-permission";
import { canManage, isAdminOrAbove, isSuperAdmin } from "@/lib/ui-access";
import { AppError } from "@/lib/result";
import {
  actAs,
  actAsAnonymous,
  createUser,
  expectOk,
  uploadFile,
  type TestUser,
} from "../../../helpers";
import { accessUser, HOUR, isoIn } from "../../../helpers/sharing-helpers";

let superadmin: TestUser;
let admin: TestUser;
let owner: TestUser;
let viewer: TestUser;
let guest: TestUser;
let stranger: TestUser;

beforeAll(async () => {
  [superadmin, admin, owner, viewer, guest, stranger] = await Promise.all([
    createUser({ role: "SUPERADMIN" }),
    createUser({ role: "ADMIN" }),
    createUser(),
    createUser(),
    createUser({ role: "GUEST" }),
    createUser(),
  ]);
});

async function ownFile(opts: { visibility?: "PUBLIC" | "PRIVATE"; folderPath?: string; by?: TestUser } = {}) {
  actAs(opts.by ?? owner);
  const file = await uploadFile({ visibility: opts.visibility ?? "PRIVATE", folderPath: opts.folderPath });
  return file.id;
}

async function level(user: TestUser | null, fileId: string) {
  return getCachedAccess(user ? accessUser(user) : null, fileId);
}

async function newGroup(members: TestUser[]) {
  actAs(admin);
  const { groupId } = expectOk(await createGroup({ name: `grp-${Math.random().toString(36).slice(2, 10)}` }));
  for (const m of members) expectOk(await addGroupMember({ groupId, userId: m.id }));
  return groupId;
}

describe("resolveAccess (pure resolver)", () => {
  const priv = { ownerId: "o", visibility: "PRIVATE" as const, isMentionRestricted: false };
  const pub = { ...priv, visibility: "PUBLIC" as const };

  it("orders roles by priority", () => {
    expect(hasMinimumLevel("SUPERADMIN", "ADMIN")).toBe(true);
    expect(hasMinimumLevel("EDITOR", "VIEWER")).toBe(true);
    expect(hasMinimumLevel("VIEWER", "EDITOR")).toBe(false);
    expect(hasMinimumLevel("GUEST", "GUEST")).toBe(true);
  });

  it("clamps a SUPERADMIN grant to ADMIN and GUEST grants above VIEWER to VIEWER", () => {
    expect(resolveAccess({ id: "u", role: "VIEWER" }, priv, "SUPERADMIN", false)).toBe("ADMIN");
    expect(resolveAccess({ id: "u", role: "GUEST" }, priv, "ADMIN", false)).toBe("VIEWER");
    expect(resolveAccess({ id: "u", role: "GUEST" }, priv, "EDITOR", false)).toBe("VIEWER");
    expect(resolveAccess({ id: "u", role: "GUEST" }, priv, "VIEWER", false)).toBe("VIEWER");
  });

  it("takes the higher of grant and visibility", () => {
    expect(resolveAccess({ id: "u", role: "ADMIN" }, pub, "VIEWER", false)).toBe("ADMIN");
    expect(resolveAccess({ id: "u", role: "VIEWER" }, pub, "EDITOR", false)).toBe("EDITOR");
    expect(resolveAccess(null, pub, null, false)).toBe("GUEST");
    expect(resolveAccess(null, priv, "ADMIN", false)).toBeNull();
  });
});

describe("getCachedAccess — system role × visibility × ownership", () => {
  it("resolves a PRIVATE file only for its owner and superadmins", async () => {
    const fileId = await ownFile();
    expect(await level(owner, fileId)).toBe("ADMIN");
    expect(await level(superadmin, fileId)).toBe("SUPERADMIN");
    expect(await level(admin, fileId)).toBeNull();
    expect(await level(viewer, fileId)).toBeNull();
    expect(await level(guest, fileId)).toBeNull();
    expect(await level(null, fileId)).toBeNull();
  });

  it("resolves a PUBLIC file per system role", async () => {
    const fileId = await ownFile({ visibility: "PUBLIC" });
    expect(await level(owner, fileId)).toBe("ADMIN");
    expect(await level(superadmin, fileId)).toBe("SUPERADMIN");
    expect(await level(admin, fileId)).toBe("ADMIN");
    expect(await level(viewer, fileId)).toBe("VIEWER");
    expect(await level(guest, fileId)).toBe("VIEWER");
    expect(await level(null, fileId)).toBe("GUEST");
  });

  it("gives global admins manage access to orphaned files (owner account deleted)", async () => {
    const departed = await createUser();
    const fileId = await ownFile({ by: departed });
    await db.user.delete({ where: { id: departed.id } });
    expect((await db.file.findUniqueOrThrow({ where: { id: fileId } })).ownerId).toBeNull();
    await invalidatePermCache(null, fileId);

    expect(await level(admin, fileId)).toBe("ADMIN");
    expect(await level(viewer, fileId)).toBeNull();
    expect(await level(null, fileId)).toBeNull();
  });

  it("throws NOT_FOUND for an unknown file id", async () => {
    await expect(level(viewer, "does-not-exist")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("getCachedAccess — explicit grants", () => {
  it("honours a direct user grant at each share tier", async () => {
    for (const role of ["VIEWER", "EDITOR", "ADMIN"] as const) {
      const fileId = await ownFile();
      actAs(owner);
      expectOk(await grantFileRole({ fileId, targetUserId: viewer.id, role }));
      expect(await level(viewer, fileId)).toBe(role);
      expect(await level(stranger, fileId)).toBeNull();
    }
  });

  it("keeps system GUESTs read-only whatever they are granted", async () => {
    const fileId = await ownFile();
    actAs(owner);
    expectOk(await grantFileRole({ fileId, targetUserId: guest.id, role: "ADMIN" }));
    expect(await level(guest, fileId)).toBe("VIEWER");
  });

  it("lets a grant lift an ADMIN above visibility on a PRIVATE file", async () => {
    const fileId = await ownFile();
    actAs(owner);
    expectOk(await grantFileRole({ fileId, targetUserId: admin.id, role: "EDITOR" }));
    expect(await level(admin, fileId)).toBe("EDITOR");
  });

  it("clamps a legacy SUPERADMIN grant row to ADMIN", async () => {
    const fileId = await ownFile();
    // Not creatable through the UI (share tiers stop at ADMIN); legacy rows can hold it.
    await db.filePermission.create({ data: { fileId, userId: viewer.id, role: "SUPERADMIN" } });
    await invalidatePermCache(viewer.id, fileId);
    expect(await level(viewer, fileId)).toBe("ADMIN");
  });

  it("ignores an expired direct grant", async () => {
    const fileId = await ownFile();
    actAs(owner);
    expectOk(await grantFileRole({ fileId, targetUserId: viewer.id, role: "EDITOR", expiresAt: isoIn(HOUR) }));
    expect(await level(viewer, fileId)).toBe("EDITOR");

    // Time passes: the grant's expiry is now behind us.
    await db.filePermission.updateMany({ where: { fileId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await invalidatePermCache(viewer.id, fileId);
    expect(await level(viewer, fileId)).toBeNull();
  });

  it("honours group grants and ignores expired ones", async () => {
    const groupId = await newGroup([viewer]);
    const fileId = await ownFile();
    actAs(owner);
    expectOk(await grantGroupRole({ fileId, groupId, role: "EDITOR" }));
    expect(await level(viewer, fileId)).toBe("EDITOR");
    expect(await level(stranger, fileId)).toBeNull();

    await db.fileGroupPermission.updateMany({ where: { fileId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await invalidatePermCache(null, fileId);
    expect(await level(viewer, fileId)).toBeNull();
  });

  it("takes the highest of direct, group and folder grants", async () => {
    const groupId = await newGroup([stranger]);
    const fileId = await ownFile();
    actAs(owner);
    expectOk(await grantFileRole({ fileId, targetUserId: stranger.id, role: "VIEWER" }));
    expectOk(await grantGroupRole({ fileId, groupId, role: "ADMIN" }));
    expect(await level(stranger, fileId)).toBe("ADMIN");
  });

  it("cascades folder ownership and folder shares (user and group) to the subtree", async () => {
    const folderOwner = await createUser();
    const editor = await createUser();
    const groupMember = await createUser();
    const groupId = await newGroup([groupMember]);

    actAs(folderOwner);
    expectOk(await createFolder({ parentPath: "/", name: "perm-tree" }));
    expectOk(await createFolder({ parentPath: "/perm-tree", name: "deep" }));
    expectOk(await shareFolder({ path: "/perm-tree", targetType: "user", targetId: editor.id, role: "EDITOR" }));
    expectOk(await shareFolder({ path: "/perm-tree", targetType: "group", targetId: groupId, role: "VIEWER" }));
    expectOk(await shareFolder({ path: "/perm-tree", targetType: "user", targetId: guest.id, role: "EDITOR" }));

    // The editor may upload into the governed folder; the file is theirs.
    const fileId = await ownFile({ by: editor, folderPath: "/perm-tree/deep" });

    expect(await level(editor, fileId)).toBe("ADMIN"); // owner of the file
    expect(await level(folderOwner, fileId)).toBe("ADMIN"); // owner of the folder
    expect(await level(groupMember, fileId)).toBe("VIEWER");
    expect(await level(guest, fileId)).toBe("VIEWER"); // clamped
    expect(await level(stranger, fileId)).toBeNull();
    expect(await level(admin, fileId)).toBeNull();
  });

  it("does not let a sibling folder share leak into another path with the same prefix", async () => {
    const folderOwner = await createUser();
    actAs(folderOwner);
    expectOk(await createFolder({ parentPath: "/", name: "pre" }));
    expectOk(await shareFolder({ path: "/pre", targetType: "user", targetId: stranger.id, role: "VIEWER" }));
    const fileId = await ownFile({ by: owner, folderPath: "/prefix-other" });
    expect(await level(stranger, fileId)).toBeNull();
    const ids = await filterAccessibleFileIds(accessUser(stranger), [fileId]);
    expect(ids.has(fileId)).toBe(false);
  });
});

describe("getCachedAccess — mention restriction", () => {
  it("gates visibility-derived access to mentioned users but keeps explicit grants", async () => {
    const fileId = await ownFile({ visibility: "PUBLIC" });
    const mentioned = await createUser();
    const granted = await createUser();
    actAs(owner);
    expectOk(await grantFileRole({ fileId, targetUserId: granted.id, role: "VIEWER" }));
    expectOk(await addMention({ fileId, mentionedUserId: mentioned.id }));
    expectOk(await setMentionRestricted({ fileId, isMentionRestricted: true }));

    expect(await level(null, fileId)).toBeNull();
    expect(await level(viewer, fileId)).toBeNull();
    expect(await level(mentioned, fileId)).toBe("VIEWER");
    expect(await level(granted, fileId)).toBe("VIEWER");
    expect(await level(owner, fileId)).toBe("ADMIN");
    expect(await level(superadmin, fileId)).toBe("SUPERADMIN");
    // Global admins lose their moderation access through the gate too.
    expect(await level(admin, fileId)).toBeNull();
  });
});

describe("permission cache in Redis", () => {
  it("serves a cached decision until the file epoch is bumped", async () => {
    const fileId = await ownFile();
    expect(await level(viewer, fileId)).toBeNull();
    const keys = await redis.keys(`perm:${viewer.id}:${fileId}*`);
    expect(keys).toHaveLength(1);
    expect(await redis.get(keys[0])).toBe("NONE");

    // A write that bypasses the actions (no invalidation) is not seen yet…
    await db.file.update({ where: { id: fileId }, data: { visibility: "PUBLIC" } });
    expect(await level(viewer, fileId)).toBeNull();

    // …until the file's epoch changes.
    await invalidatePermCache(null, fileId);
    expect(await level(viewer, fileId)).toBe("VIEWER");
  });

  it("invalidates on visibility changes made through the action", async () => {
    const fileId = await ownFile({ visibility: "PUBLIC" });
    expect(await level(viewer, fileId)).toBe("VIEWER");
    actAs(owner);
    expectOk(await setVisibility({ fileId, visibility: "PRIVATE" }));
    expect(await level(viewer, fileId)).toBeNull();
  });

  it("bumps a per-user epoch without touching other users' entries", async () => {
    const fileId = await ownFile({ visibility: "PUBLIC" });
    expect(await level(viewer, fileId)).toBe("VIEWER");
    expect(await level(stranger, fileId)).toBe("VIEWER");

    await db.file.update({ where: { id: fileId }, data: { visibility: "PRIVATE" } });
    await invalidatePermCache(viewer.id, null);
    expect(await level(viewer, fileId)).toBeNull();
    expect(await level(stranger, fileId)).toBe("VIEWER"); // still the cached decision

    await invalidatePermCache(null, null); // global epoch
    expect(await level(stranger, fileId)).toBeNull();
  });

  it("caps the cache TTL at the expiry of a time-limited grant", async () => {
    const fileId = await ownFile();
    actAs(owner);
    expectOk(await grantFileRole({ fileId, targetUserId: viewer.id, role: "VIEWER", expiresAt: isoIn(90_000) }));
    expect(await level(viewer, fileId)).toBe("VIEWER");
    const [key] = await redis.keys(`perm:${viewer.id}:${fileId}*`);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(90);
  });

  it("uses a 5 minute TTL and a shared guest key for anonymous visitors", async () => {
    const fileId = await ownFile({ visibility: "PUBLIC" });
    expect(await level(null, fileId)).toBe("GUEST");
    const [key] = await redis.keys(`perm:guest:${fileId}*`);
    expect(await redis.get(key)).toBe("GUEST");
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(290);
    expect(ttl).toBeLessThanOrEqual(300);
  });

  it("sees group membership changes immediately through the user epoch", async () => {
    const member = await createUser();
    const groupId = await newGroup([]);
    const fileId = await ownFile();
    actAs(owner);
    expectOk(await grantGroupRole({ fileId, groupId, role: "VIEWER" }));
    expect(await level(member, fileId)).toBeNull();
    actAs(admin);
    expectOk(await addGroupMember({ groupId, userId: member.id }));
    expect(await level(member, fileId)).toBe("VIEWER");
  });
});

describe("requireAccess / requireContributor / withPermission", () => {
  it("returns the level when sufficient and throws FORBIDDEN otherwise", async () => {
    const fileId = await ownFile({ visibility: "PUBLIC" });
    expect(await requireAccess(accessUser(viewer), fileId, "VIEWER")).toBe("VIEWER");
    expect(await requireAccess(null, fileId, "GUEST")).toBe("GUEST");
    const err = await requireAccess(accessUser(viewer), fileId, "EDITOR").catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("FORBIDDEN");
    await expect(requireAccess(null, fileId, "VIEWER")).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses an empty decision as FORBIDDEN", async () => {
    const fileId = await ownFile();
    await expect(requireAccess(accessUser(stranger), fileId, "GUEST")).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("requires EDITOR+ or a mention to contribute", async () => {
    const fileId = await ownFile({ visibility: "PUBLIC" });
    const mentioned = await createUser();
    const editor = await createUser();
    actAs(owner);
    expectOk(await addMention({ fileId, mentionedUserId: mentioned.id }));
    expectOk(await grantFileRole({ fileId, targetUserId: editor.id, role: "EDITOR" }));

    await expect(requireContributor(accessUser(viewer), fileId)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Only collaborators can contribute to this file",
    });
    expect(await requireContributor(accessUser(mentioned), fileId)).toBe("VIEWER");
    expect(await requireContributor(accessUser(editor), fileId)).toBe("EDITOR");
    expect(await requireContributor(accessUser(owner), fileId)).toBe("ADMIN");

    const privateId = await ownFile();
    await expect(requireContributor(accessUser(viewer), privateId)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("withPermission resolves the session user (or anonymous) from the request", async () => {
    const fileId = await ownFile({ visibility: "PUBLIC" });

    actAsAnonymous();
    const anon = await withPermission(fileId, "GUEST");
    expect(anon).toEqual({ user: null, level: "GUEST" });
    await expect(withPermission(fileId, "VIEWER")).rejects.toMatchObject({ code: "FORBIDDEN" });

    actAs(owner);
    const own = await withPermission(fileId, "ADMIN");
    expect(own.level).toBe("ADMIN");
    expect(own.user?.id).toBe(owner.id);

    actAs(viewer);
    await expect(withPermission(fileId, "EDITOR")).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("filterAccessibleFileIds mirrors the resolver", () => {
  it("returns exactly the files getCachedAccess would allow, live files only", async () => {
    const groupMember = await createUser();
    const groupId = await newGroup([groupMember]);
    const mentioned = await createUser();

    const priv = await ownFile();
    const pub = await ownFile({ visibility: "PUBLIC" });
    const restricted = await ownFile({ visibility: "PUBLIC" });
    const granted = await ownFile();
    const viaGroup = await ownFile();
    const deleted = await ownFile({ visibility: "PUBLIC" });
    const expired = await ownFile({ visibility: "PUBLIC" });

    actAs(owner);
    expectOk(await addMention({ fileId: restricted, mentionedUserId: mentioned.id }));
    expectOk(await setMentionRestricted({ fileId: restricted, isMentionRestricted: true }));
    expectOk(await grantFileRole({ fileId: granted, targetUserId: viewer.id, role: "VIEWER" }));
    expectOk(await grantGroupRole({ fileId: viaGroup, groupId, role: "VIEWER" }));
    await db.file.update({ where: { id: deleted }, data: { deletedAt: new Date() } });
    await db.file.update({ where: { id: expired }, data: { expiresAt: new Date(Date.now() - 1000) } });

    const all = [priv, pub, restricted, granted, viaGroup, deleted, expired];
    const sorted = (s: Set<string>) => [...s].sort();

    expect(sorted(await filterAccessibleFileIds(null, all))).toEqual([pub].sort());
    expect(sorted(await filterAccessibleFileIds(accessUser(viewer), all))).toEqual([pub, granted].sort());
    expect(sorted(await filterAccessibleFileIds(accessUser(groupMember), all))).toEqual([pub, viaGroup].sort());
    expect(sorted(await filterAccessibleFileIds(accessUser(mentioned), all))).toEqual([pub, restricted].sort());
    expect(sorted(await filterAccessibleFileIds(accessUser(owner), all))).toEqual(
      [priv, pub, restricted, granted, viaGroup].sort(),
    );
    expect(sorted(await filterAccessibleFileIds(accessUser(superadmin), all))).toEqual(
      [priv, pub, restricted, granted, viaGroup].sort(),
    );

    // Parity with the resolver for every live file and caller.
    const live = [priv, pub, restricted, granted, viaGroup];
    for (const user of [null, viewer, groupMember, mentioned, owner, admin, guest]) {
      const ids = await filterAccessibleFileIds(user ? accessUser(user) : null, live);
      for (const id of live) {
        expect(ids.has(id), `${user?.username ?? "anonymous"} / ${id}`).toBe(!!(await level(user, id)));
      }
    }
  });

  it("returns an empty set for no ids and ignores unknown ids", async () => {
    expect((await filterAccessibleFileIds(accessUser(viewer), [])).size).toBe(0);
    expect((await filterAccessibleFileIds(accessUser(superadmin), ["nope"])).size).toBe(0);
  });

  it("includes orphaned files for global admins only", async () => {
    const departed = await createUser();
    const fileId = await ownFile({ by: departed });
    await db.user.delete({ where: { id: departed.id } });
    expect((await filterAccessibleFileIds(accessUser(admin), [fileId])).has(fileId)).toBe(true);
    expect((await filterAccessibleFileIds(accessUser(viewer), [fileId])).has(fileId)).toBe(false);
  });
});

describe("lib/ui-access display checks", () => {
  it("agree with server-side manage rights for owners, admins and read-only files", async () => {
    const fileId = await ownFile();
    const row = await db.file.findUniqueOrThrow({ where: { id: fileId } });
    expect(canManage(row, owner.id, owner.role)).toBe(true);
    expect(canManage(row, stranger.id, stranger.role)).toBe(false);
    expect(canManage(row, admin.id, "ADMIN")).toBe(true);
    expect(canManage({ ...row, isReadOnly: true }, owner.id, owner.role)).toBe(false);
    expect(canManage({ ...row, isReadOnly: true }, superadmin.id, "SUPERADMIN")).toBe(true);
    expect(isAdminOrAbove("ADMIN") && isAdminOrAbove("SUPERADMIN")).toBe(true);
    expect(isAdminOrAbove("VIEWER")).toBe(false);
    expect(isSuperAdmin("SUPERADMIN")).toBe(true);
    expect(isSuperAdmin("ADMIN")).toBe(false);
  });
});
