import { beforeAll, describe, expect, it } from "vitest";
import {
  addGroupMember,
  createGroup,
  deleteGroup,
  getFileGroupPermissions,
  getGroup,
  grantGroupRole,
  listGroups,
  removeGroupMember,
  revokeGroupRole,
  setGroupManager,
  updateGroup,
} from "@/actions/groups";
import { grantFileRole } from "@/actions/roles";
import { db } from "@/lib/db";
import { getCachedAccess } from "@/lib/permissions";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { accessUser, auditRows, HOUR, isoIn, notificationsOf } from "../../../helpers/sharing-helpers";

let superadmin: TestUser;
let admin: TestUser;
let viewer: TestUser;
let guest: TestUser;

beforeAll(async () => {
  [superadmin, admin, viewer, guest] = await Promise.all([
    createUser({ role: "SUPERADMIN" }),
    createUser({ role: "ADMIN", name: "Ada Admin" }),
    createUser(),
    createUser({ role: "GUEST" }),
  ]);
});

let counter = 0;
async function makeGroup(members: TestUser[] = [], managers: TestUser[] = []) {
  actAs(admin);
  const { groupId } = expectOk(await createGroup({ name: `Team ${++counter} ${Date.now()}` }));
  for (const m of [...members, ...managers]) expectOk(await addGroupMember({ groupId, userId: m.id }));
  for (const m of managers) expectOk(await setGroupManager({ groupId, userId: m.id, isManager: true }));
  return groupId;
}

describe("createGroup", () => {
  it("is limited to system admins", async () => {
    actAsAnonymous();
    expectErr(await createGroup({ name: "Nope" }), "UNAUTHORIZED");
    for (const user of [viewer, guest]) {
      actAs(user);
      expectErr(await createGroup({ name: "Nope" }), "FORBIDDEN", "Only administrators can create groups");
    }
    actAs(superadmin);
    expectOk(await createGroup({ name: "By Superadmin" }));
    expect(await db.group.count({ where: { name: "Nope" } })).toBe(0);
  });

  it("creates a group with a trimmed name and optional description, audited", async () => {
    actAs(admin);
    const { groupId } = expectOk(await createGroup({ name: "  Design  ", description: "  " }));
    const row = await db.group.findUniqueOrThrow({ where: { id: groupId } });
    expect(row).toMatchObject({ name: "Design", description: null, createdById: admin.id });
    const { groupId: withDesc } = expectOk(await createGroup({ name: "Ops", description: " Runs things " }));
    expect((await db.group.findUniqueOrThrow({ where: { id: withDesc } })).description).toBe("Runs things");
    const [audit] = await auditRows("group.create", groupId);
    expect(audit).toMatchObject({ actorId: admin.id, targetType: "group", metadata: { name: "Design" } });
  });

  it("validates the name and refuses duplicates", async () => {
    actAs(admin);
    expectErr(await createGroup({ name: "x" }), "BAD_REQUEST", "at least 2 characters");
    expectErr(await createGroup({ name: "y".repeat(65) }), "BAD_REQUEST", "at most 64 characters");
    expectErr(await createGroup({ name: "Fine", description: "d".repeat(281) }), "BAD_REQUEST");
    expectOk(await createGroup({ name: "Unique One" }));
    expectErr(await createGroup({ name: "Unique One" }), "CONFLICT", "A group with this name already exists");
  });
});

describe("listGroups / getGroup", () => {
  it("lists every group alphabetically with the caller's membership", async () => {
    const member = await createUser();
    const manager = await createUser();
    actAs(admin);
    const { groupId: zeta } = expectOk(await createGroup({ name: "zz Zeta" }));
    const { groupId: alpha } = expectOk(await createGroup({ name: "00 Alpha" }));
    expectOk(await addGroupMember({ groupId: alpha, userId: member.id }));
    expectOk(await addGroupMember({ groupId: alpha, userId: manager.id }));
    expectOk(await setGroupManager({ groupId: alpha, userId: manager.id, isManager: true }));

    actAsAnonymous();
    expectErr(await listGroups(), "UNAUTHORIZED");

    actAs(member);
    const list = expectOk(await listGroups());
    const names = list.map((g) => g.name);
    expect(names).toEqual([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(list.find((g) => g.id === alpha)).toMatchObject({ memberCount: 2, isMember: true, isManager: false });
    expect(list.find((g) => g.id === zeta)).toMatchObject({ memberCount: 0, isMember: false, isManager: false });

    actAs(manager);
    expect(expectOk(await listGroups()).find((g) => g.id === alpha)).toMatchObject({ isManager: true });
  });

  it("returns members (managers first) and who can manage", async () => {
    const member = await createUser({ name: "Mem Ber" });
    const manager = await createUser({ name: "Man Ager" });
    const groupId = await makeGroup([member], [manager]);

    actAs(member);
    const detail = expectOk(await getGroup({ groupId }));
    expect(detail).toMatchObject({ memberCount: 2, isMember: true, isManager: false, canManage: false });
    expect(detail.members.map((m) => [m.name, m.isManager])).toEqual([
      ["Man Ager", true],
      ["Mem Ber", false],
    ]);
    expect(detail.members[1]).toMatchObject({ userId: member.id, email: member.email, username: member.username });

    actAs(manager);
    expect(expectOk(await getGroup({ groupId })).canManage).toBe(true);
    actAs(admin);
    expect(expectOk(await getGroup({ groupId }))).toMatchObject({ canManage: true, isMember: false });
    actAs(viewer);
    expect(expectOk(await getGroup({ groupId })).canManage).toBe(false);
    expectErr(await getGroup({ groupId: "missing" }), "NOT_FOUND");
    expectErr(await getGroup({}), "BAD_REQUEST");
  });
});

describe("updateGroup", () => {
  it("lets system admins and group managers rename, not plain members", async () => {
    const member = await createUser();
    const manager = await createUser();
    const groupId = await makeGroup([member], [manager]);

    actAs(member);
    expectErr(await updateGroup({ groupId, name: "Hijack" }), "FORBIDDEN", "Only group managers can do this");
    actAs(viewer);
    expectErr(await updateGroup({ groupId, name: "Hijack" }), "FORBIDDEN");

    actAs(manager);
    expectOk(await updateGroup({ groupId, name: `Renamed ${groupId}`, description: "New desc" }));
    expect(await db.group.findUniqueOrThrow({ where: { id: groupId } })).toMatchObject({
      name: `Renamed ${groupId}`,
      description: "New desc",
    });
    expect(await auditRows("group.update", groupId)).toHaveLength(1);

    // Keeping its own name is not a clash.
    actAs(admin);
    expectOk(await updateGroup({ groupId, name: `Renamed ${groupId}` }));
  });

  it("refuses name clashes and unknown groups", async () => {
    const a = await makeGroup();
    const b = await makeGroup();
    const bName = (await db.group.findUniqueOrThrow({ where: { id: b } })).name;
    actAs(admin);
    expectErr(await updateGroup({ groupId: a, name: bName }), "CONFLICT");
    expectErr(await updateGroup({ groupId: "missing", name: "Whatever" }), "NOT_FOUND");
    expectErr(await updateGroup({ groupId: a, name: "x" }), "BAD_REQUEST");
  });
});

describe("membership", () => {
  it("adds members idempotently, notifies them and audits", async () => {
    const newcomer = await createUser();
    const groupId = await makeGroup();
    actAs(admin);
    expectOk(await addGroupMember({ groupId, userId: newcomer.id }));
    expectOk(await addGroupMember({ groupId, userId: newcomer.id }));
    expect(await db.groupMember.count({ where: { groupId } })).toBe(1);
    expect(await auditRows("group.member_add", groupId)).toHaveLength(1);
    const [note] = await notificationsOf(newcomer.id);
    expect(note).toMatchObject({ type: "GROUP" });
    expect(note.message).toMatch(/^Ada Admin added you to the group "Team/);

    // Adding oneself sends no notification.
    expectOk(await addGroupMember({ groupId, userId: admin.id }));
    expect((await notificationsOf(admin.id)).filter((n) => n.type === "GROUP")).toHaveLength(0);
  });

  it("lets managers add and remove members, but not plain members", async () => {
    const member = await createUser();
    const manager = await createUser();
    const outsider = await createUser();
    const groupId = await makeGroup([member], [manager]);

    actAs(member);
    expectErr(await addGroupMember({ groupId, userId: outsider.id }), "FORBIDDEN");
    expectErr(await removeGroupMember({ groupId, userId: manager.id }), "FORBIDDEN");

    actAs(manager);
    expectOk(await addGroupMember({ groupId, userId: outsider.id }));
    expectOk(await removeGroupMember({ groupId, userId: outsider.id }));
    expect(await auditRows("group.member_remove", groupId)).toHaveLength(1);
    expectErr(await addGroupMember({ groupId, userId: "missing-user" }), "NOT_FOUND", "User not found");
    expectErr(await addGroupMember({ groupId: "missing", userId: outsider.id }), "NOT_FOUND", "Group not found");
  });

  it("lets any member leave, and removing a non-member is a silent no-op", async () => {
    const member = await createUser();
    const groupId = await makeGroup([member]);
    actAs(member);
    expectOk(await removeGroupMember({ groupId, userId: member.id }));
    expect(await db.groupMember.count({ where: { groupId, userId: member.id } })).toBe(0);
    const [leave] = await auditRows("group.leave", groupId);
    expect(leave.actorId).toBe(member.id);
    expectOk(await removeGroupMember({ groupId, userId: member.id }));
    expect(await auditRows("group.leave", groupId)).toHaveLength(1);
  });

  it("changes file access immediately when membership changes", async () => {
    const owner = await createUser();
    const member = await createUser();
    const groupId = await makeGroup();
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantGroupRole({ fileId: file.id, groupId, role: "EDITOR" }));

    expect(await getCachedAccess(accessUser(member), file.id)).toBeNull();
    actAs(admin);
    expectOk(await addGroupMember({ groupId, userId: member.id }));
    expect(await getCachedAccess(accessUser(member), file.id)).toBe("EDITOR");
    expectOk(await removeGroupMember({ groupId, userId: member.id }));
    expect(await getCachedAccess(accessUser(member), file.id)).toBeNull();
  });

  it("promotes and demotes managers", async () => {
    const member = await createUser();
    const outsider = await createUser();
    const groupId = await makeGroup([member]);
    actAs(member);
    expectErr(await setGroupManager({ groupId, userId: member.id, isManager: true }), "FORBIDDEN");

    actAs(admin);
    expectOk(await setGroupManager({ groupId, userId: member.id, isManager: true }));
    actAs(member);
    expectOk(await addGroupMember({ groupId, userId: outsider.id }));
    expectOk(await setGroupManager({ groupId, userId: member.id, isManager: false }));
    expectErr(await addGroupMember({ groupId, userId: viewer.id }), "FORBIDDEN");

    actAs(admin);
    expectErr(await setGroupManager({ groupId, userId: viewer.id, isManager: true }), "NOT_FOUND", "Member not found");
    expectErr(await setGroupManager({ groupId, userId: member.id }), "BAD_REQUEST");
    expect(await auditRows("group.member_manager", groupId)).toHaveLength(2);
  });
});

describe("deleteGroup", () => {
  it("is limited to system admins, even for group managers", async () => {
    const manager = await createUser();
    const groupId = await makeGroup([], [manager]);
    actAs(manager);
    expectErr(await deleteGroup({ groupId }), "FORBIDDEN", "Only administrators can delete groups");
    actAs(admin);
    expectErr(await deleteGroup({ groupId: "missing" }), "NOT_FOUND");
  });

  it("removes the group, its memberships and file grants, and revokes access", async () => {
    const owner = await createUser();
    const member = await createUser();
    const groupId = await makeGroup([member]);
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantGroupRole({ fileId: file.id, groupId, role: "VIEWER" }));
    expect(await getCachedAccess(accessUser(member), file.id)).toBe("VIEWER");

    actAs(superadmin);
    expect(expectOk(await deleteGroup({ groupId }))).toEqual({ groupId });
    expect(await db.group.findUnique({ where: { id: groupId } })).toBeNull();
    expect(await db.groupMember.count({ where: { groupId } })).toBe(0);
    expect(await db.fileGroupPermission.count({ where: { groupId } })).toBe(0);
    expect(await getCachedAccess(accessUser(member), file.id)).toBeNull();
    const [audit] = await auditRows("group.delete", groupId);
    expect(audit.metadata).toMatchObject({ members: 1 });
  });
});

describe("file ↔ group sharing", () => {
  it("shares a file with a group, notifying members except the granter and owner", async () => {
    const owner = await createUser({ name: "File Owner" });
    const coManager = await createUser({ name: "Co Manager" });
    const a = await createUser();
    const b = await createUser();
    const groupId = await makeGroup([a, b, owner, coManager]);
    const groupName = (await db.group.findUniqueOrThrow({ where: { id: groupId } })).name;
    actAs(owner);
    const file = await uploadFile({ name: "plan.txt" });
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: coManager.id, role: "ADMIN" }));

    actAs(coManager);
    expectOk(await grantGroupRole({ fileId: file.id, groupId, role: "VIEWER" }));
    for (const u of [a, b]) {
      const notes = (await notificationsOf(u.id)).filter((n) => n.type === "SHARE");
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ fileId: file.id, message: `Co Manager shared "plan.txt" with ${groupName} as Viewer.` });
    }
    for (const u of [owner, coManager]) {
      expect((await notificationsOf(u.id)).filter((n) => n.type === "SHARE" && n.message.includes(groupName))).toHaveLength(0);
    }

    // Same role again: no new notification. Level change: notified again.
    expectOk(await grantGroupRole({ fileId: file.id, groupId, role: "VIEWER" }));
    expect((await notificationsOf(a.id)).filter((n) => n.type === "SHARE")).toHaveLength(1);
    expectOk(await grantGroupRole({ fileId: file.id, groupId, role: "ADMIN" }));
    expect((await notificationsOf(a.id))[0].message).toContain("as Manager.");
    expect(await getCachedAccess(accessUser(a), file.id)).toBe("ADMIN");
    expect(await db.fileGroupPermission.count({ where: { fileId: file.id } })).toBe(1);
    const audits = await auditRows("role.grant_group", file.id);
    expect(audits).toHaveLength(3);
    expect(audits[0]).toMatchObject({ actorId: coManager.id, metadata: { groupId, role: "VIEWER", expiresAt: null } });
  });

  it("requires manage access and valid input", async () => {
    const owner = await createUser();
    const editor = await createUser();
    const groupId = await makeGroup();
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: editor.id, role: "EDITOR" }));

    actAsAnonymous();
    expectErr(await grantGroupRole({ fileId: file.id, groupId, role: "VIEWER" }), "UNAUTHORIZED");
    for (const user of [editor, admin, viewer]) {
      actAs(user);
      expectErr(await grantGroupRole({ fileId: file.id, groupId, role: "VIEWER" }), "FORBIDDEN");
    }
    actAs(owner);
    expectErr(await grantGroupRole({ fileId: file.id, groupId, role: "SUPERADMIN" }), "BAD_REQUEST");
    expectErr(await grantGroupRole({ fileId: file.id, groupId, role: "GUEST" }), "BAD_REQUEST");
    expectErr(await grantGroupRole({ fileId: file.id, groupId, role: "VIEWER", expiresAt: new Date(0).toISOString() }), "BAD_REQUEST", "Expiry must be in the future");
    expectErr(await grantGroupRole({ fileId: file.id, groupId: "missing", role: "VIEWER" }), "NOT_FOUND", "Group not found");
    expectErr(await grantGroupRole({ fileId: "missing", groupId, role: "VIEWER" }), "NOT_FOUND");
    actAs(superadmin);
    expectOk(await grantGroupRole({ fileId: file.id, groupId, role: "VIEWER" }));
  });

  it("lists active group shares to anyone who can read the file", async () => {
    const owner = await createUser({ name: "Lister" });
    const member = await createUser();
    const live = await makeGroup([member]);
    const stale = await makeGroup();
    actAs(owner);
    const file = await uploadFile();
    const until = isoIn(HOUR);
    expectOk(await grantGroupRole({ fileId: file.id, groupId: live, role: "EDITOR", expiresAt: until }));
    expectOk(await grantGroupRole({ fileId: file.id, groupId: stale, role: "VIEWER", expiresAt: isoIn(HOUR) }));
    await db.fileGroupPermission.updateMany({ where: { groupId: stale }, data: { expiresAt: new Date(Date.now() - 1) } });

    actAs(member);
    const list = expectOk(await getFileGroupPermissions({ fileId: file.id }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ groupId: live, memberCount: 1, role: "EDITOR", expiresAt: until, grantedBy: "Lister" });

    actAs(viewer);
    expectErr(await getFileGroupPermissions({ fileId: file.id }), "FORBIDDEN");
    actAsAnonymous();
    expectErr(await getFileGroupPermissions({ fileId: file.id }), "UNAUTHORIZED");
  });

  it("revokes a group share and the members' access", async () => {
    const owner = await createUser();
    const member = await createUser();
    const groupId = await makeGroup([member]);
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantGroupRole({ fileId: file.id, groupId, role: "VIEWER" }));
    expect(await getCachedAccess(accessUser(member), file.id)).toBe("VIEWER");

    actAs(member);
    expectErr(await revokeGroupRole({ fileId: file.id, groupId }), "FORBIDDEN");
    actAs(owner);
    expect(expectOk(await revokeGroupRole({ fileId: file.id, groupId }))).toEqual({ success: true });
    expect(await getCachedAccess(accessUser(member), file.id)).toBeNull();
    expectOk(await revokeGroupRole({ fileId: file.id, groupId }));
    expect(await auditRows("role.revoke_group", file.id)).toHaveLength(1);
  });
});
