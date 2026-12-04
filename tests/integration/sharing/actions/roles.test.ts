import { beforeAll, describe, expect, it } from "vitest";
import {
  getFilePermissions,
  grantFileRole,
  leaveShare,
  revokeFileRole,
  setSystemRole,
} from "@/actions/roles";
import { addGroupMember, createGroup, grantGroupRole } from "@/actions/groups";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { getCachedAccess } from "@/lib/permissions";
import { createShareLink } from "@/actions/share-links";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { accessUser, auditRows, HOUR, isoIn, notificationsOf } from "../../../helpers/sharing-helpers";

let superadmin: TestUser;
let admin: TestUser;

beforeAll(async () => {
  [superadmin, admin] = await Promise.all([createUser({ role: "SUPERADMIN" }), createUser({ role: "ADMIN" })]);
});

async function sessionRole(user: TestUser) {
  actAs(user);
  return (await getCurrentUser())?.user.role;
}

describe("setSystemRole", () => {
  it("is limited to admins and superadmins", async () => {
    const target = await createUser();
    actAsAnonymous();
    expectErr(await setSystemRole({ userId: target.id, newRole: "ADMIN" }), "FORBIDDEN");
    for (const role of ["VIEWER", "GUEST"] as const) {
      const caller = await createUser({ role });
      actAs(caller);
      expectErr(await setSystemRole({ userId: target.id, newRole: "ADMIN" }), "FORBIDDEN");
    }
    expect((await db.user.findUniqueOrThrow({ where: { id: target.id } })).role).toBe("VIEWER");
  });

  it("changes the role, refreshes live sessions, invalidates permissions and audits", async () => {
    const target = await createUser();
    const owner = await createUser();
    actAs(owner);
    const file = await uploadFile({ visibility: "PUBLIC" });
    expect(await getCachedAccess(accessUser(target), file.id)).toBe("VIEWER");

    actAs(admin);
    expect(expectOk(await setSystemRole({ userId: target.id, newRole: "ADMIN" }))).toEqual({ success: true });
    expect((await db.user.findUniqueOrThrow({ where: { id: target.id } })).role).toBe("ADMIN");
    // The target's existing session sees the new role without signing in again.
    expect(await sessionRole(target)).toBe("ADMIN");
    expect(await getCachedAccess({ id: target.id, role: "ADMIN" }, file.id)).toBe("ADMIN");

    const [audit] = await auditRows("role.set_system", target.id);
    expect(audit).toMatchObject({ actorId: admin.id, targetType: "user", metadata: { oldRole: "VIEWER", newRole: "ADMIN" } });

    actAs(admin);
    expectOk(await setSystemRole({ userId: target.id, newRole: "GUEST" }));
    expect(await sessionRole(target)).toBe("GUEST");
  });

  it("refuses self-changes for everyone (no self-escalation, no last-superadmin demotion)", async () => {
    actAs(admin);
    expectErr(await setSystemRole({ userId: admin.id, newRole: "SUPERADMIN" }), "FORBIDDEN", "You cannot change your own role");
    actAs(superadmin);
    expectErr(await setSystemRole({ userId: superadmin.id, newRole: "VIEWER" }), "FORBIDDEN", "You cannot change your own role");
    expect((await db.user.findUniqueOrThrow({ where: { id: superadmin.id } })).role).toBe("SUPERADMIN");
  });

  it("reserves SUPERADMIN grants and superadmin targets for superadmins", async () => {
    const target = await createUser();
    const otherSuper = await createUser({ role: "SUPERADMIN" });
    actAs(admin);
    expectErr(await setSystemRole({ userId: target.id, newRole: "SUPERADMIN" }), "FORBIDDEN", "Only superadmin can grant superadmin role");
    expectErr(await setSystemRole({ userId: otherSuper.id, newRole: "VIEWER" }), "FORBIDDEN", "Only superadmin can modify a superadmin");

    actAs(superadmin);
    expectOk(await setSystemRole({ userId: target.id, newRole: "SUPERADMIN" }));
    expectOk(await setSystemRole({ userId: otherSuper.id, newRole: "ADMIN" }));
    expect((await db.user.findUniqueOrThrow({ where: { id: otherSuper.id } })).role).toBe("ADMIN");
  });

  it("lets admins manage other admins", async () => {
    const otherAdmin = await createUser({ role: "ADMIN" });
    actAs(admin);
    expectOk(await setSystemRole({ userId: otherAdmin.id, newRole: "VIEWER" }));
    expect(await sessionRole(otherAdmin)).toBe("VIEWER");
  });

  it("validates the role and the target", async () => {
    const target = await createUser();
    actAs(superadmin);
    expectErr(await setSystemRole({ userId: target.id, newRole: "EDITOR" }), "BAD_REQUEST");
    expectErr(await setSystemRole({ userId: target.id, newRole: "ROOT" }), "BAD_REQUEST");
    expectErr(await setSystemRole({ newRole: "VIEWER" }), "BAD_REQUEST");
    expectErr(await setSystemRole({ userId: "missing", newRole: "VIEWER" }), "NOT_FOUND", "User not found");
  });
});

describe("grantFileRole", () => {
  it("grants, notifies and audits; a level change re-notifies, the same level does not", async () => {
    const owner = await createUser({ name: "Grant Owner" });
    const target = await createUser();
    actAs(owner);
    const file = await uploadFile({ name: "notes.txt" });

    expect(expectOk(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "VIEWER" }))).toEqual({ success: true });
    const perm = await db.filePermission.findUniqueOrThrow({ where: { fileId_userId: { fileId: file.id, userId: target.id } } });
    expect(perm).toMatchObject({ role: "VIEWER", expiresAt: null, grantedById: owner.id });
    expect(await getCachedAccess(accessUser(target), file.id)).toBe("VIEWER");
    let notes = (await notificationsOf(target.id)).filter((n) => n.type === "SHARE");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ fileId: file.id, message: 'Grant Owner shared "notes.txt" with you as Viewer.' });

    expectOk(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "VIEWER" }));
    expect((await notificationsOf(target.id)).filter((n) => n.type === "SHARE")).toHaveLength(1);

    const until = isoIn(48 * HOUR);
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "EDITOR", expiresAt: until }));
    notes = (await notificationsOf(target.id)).filter((n) => n.type === "SHARE");
    expect(notes).toHaveLength(2);
    expect(notes[0].message).toBe(`Grant Owner shared "notes.txt" with you as Editor until ${until.slice(0, 10)}.`);
    expect(await getCachedAccess(accessUser(target), file.id)).toBe("EDITOR");
    expect(await db.filePermission.count({ where: { fileId: file.id } })).toBe(1);

    const audits = await auditRows("role.grant_file", file.id);
    expect(audits).toHaveLength(3);
    expect(audits[2]).toMatchObject({ actorId: owner.id, metadata: { targetUserId: target.id, role: "EDITOR", expiresAt: until } });
  });

  it("requires manage access on the file", async () => {
    const owner = await createUser();
    const editor = await createUser();
    const manager = await createUser();
    const target = await createUser();
    actAs(owner);
    const file = await uploadFile({ visibility: "PUBLIC" });
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: editor.id, role: "EDITOR" }));
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: manager.id, role: "ADMIN" }));

    // Unauthenticated callers get FORBIDDEN here (other actions answer UNAUTHORIZED).
    actAsAnonymous();
    expectErr(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "VIEWER" }), "FORBIDDEN");
    actAs(editor);
    expectErr(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "VIEWER" }), "FORBIDDEN");
    actAs(target);
    expectErr(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "VIEWER" }), "FORBIDDEN");

    actAs(manager);
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "VIEWER" }));
    // Global admins moderate PUBLIC files and may share them.
    actAs(admin);
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "EDITOR" }));
    actAs(superadmin);
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "ADMIN" }));
  });

  it("refuses the owner, the caller themself, unknown users/files and bad input", async () => {
    const owner = await createUser();
    const manager = await createUser();
    const target = await createUser();
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: manager.id, role: "ADMIN" }));

    expectErr(await grantFileRole({ fileId: file.id, targetUserId: owner.id, role: "VIEWER" }), "BAD_REQUEST", "The owner already has full access");
    actAs(manager);
    expectErr(await grantFileRole({ fileId: file.id, targetUserId: manager.id, role: "EDITOR" }), "BAD_REQUEST", "You cannot change your own access");
    expectErr(await grantFileRole({ fileId: file.id, targetUserId: "missing", role: "VIEWER" }), "NOT_FOUND", "User not found");
    expectErr(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "SUPERADMIN" as never }), "BAD_REQUEST");
    expectErr(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "GUEST" as never }), "BAD_REQUEST");
    expectErr(
      await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "VIEWER", expiresAt: new Date(Date.now() - 1000).toISOString() }),
      "BAD_REQUEST",
      "Expiry must be in the future",
    );
    expectErr(await grantFileRole({ fileId: "missing", targetUserId: target.id, role: "VIEWER" }), "NOT_FOUND");
  });

  it("lets a manager grant beyond the recipient's system role except for guests", async () => {
    const owner = await createUser();
    const guest = await createUser({ role: "GUEST" });
    const viewer = await createUser();
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: viewer.id, role: "ADMIN" }));
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: guest.id, role: "ADMIN" }));
    expect(await getCachedAccess(accessUser(viewer), file.id)).toBe("ADMIN");
    expect(await getCachedAccess(accessUser(guest), file.id)).toBe("VIEWER");

    // The granted manager can then create share links.
    actAs(viewer);
    expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
    actAs(guest);
    expectErr(await createShareLink({ kind: "FILE", fileId: file.id }), "FORBIDDEN");
  });
});

describe("revokeFileRole", () => {
  it("removes a grant and access immediately", async () => {
    const owner = await createUser();
    const target = await createUser();
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "EDITOR" }));
    expect(await getCachedAccess(accessUser(target), file.id)).toBe("EDITOR");

    expect(expectOk(await revokeFileRole({ fileId: file.id, targetUserId: target.id }))).toEqual({ success: true });
    expect(await db.filePermission.count({ where: { fileId: file.id } })).toBe(0);
    expect(await getCachedAccess(accessUser(target), file.id)).toBeNull();
    expect(await auditRows("role.revoke_file", file.id)).toHaveLength(1);

    // Revoking again is a no-op that is still audited.
    expectOk(await revokeFileRole({ fileId: file.id, targetUserId: target.id }));
    expect(await auditRows("role.revoke_file", file.id)).toHaveLength(2);
  });

  it("requires manage access", async () => {
    const owner = await createUser();
    const target = await createUser();
    const editor = await createUser();
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: target.id, role: "VIEWER" }));
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: editor.id, role: "EDITOR" }));

    actAsAnonymous();
    expectErr(await revokeFileRole({ fileId: file.id, targetUserId: target.id }), "FORBIDDEN");
    actAs(editor);
    expectErr(await revokeFileRole({ fileId: file.id, targetUserId: target.id }), "FORBIDDEN");
    actAs(target);
    expectErr(await revokeFileRole({ fileId: file.id, targetUserId: target.id }), "FORBIDDEN");
    expect(await db.filePermission.count({ where: { fileId: file.id } })).toBe(2);
    actAs(superadmin);
    expectOk(await revokeFileRole({ fileId: file.id, targetUserId: target.id }));
  });
});

describe("getFilePermissions", () => {
  it("lists active grants to anyone who can read the file", async () => {
    const owner = await createUser({ name: "Perm Owner" });
    const a = await createUser();
    const b = await createUser();
    const stranger = await createUser();
    actAs(owner);
    const file = await uploadFile();
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: a.id, role: "VIEWER" }));
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: b.id, role: "EDITOR", expiresAt: isoIn(HOUR) }));
    await db.filePermission.updateMany({ where: { userId: b.id }, data: { expiresAt: new Date(Date.now() - 1) } });

    actAs(a);
    const list = expectOk(await getFilePermissions({ fileId: file.id }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      role: "VIEWER",
      user: { id: a.id, email: a.email, username: a.username, role: "VIEWER" },
      grantedBy: { id: owner.id, name: "Perm Owner" },
    });

    actAs(stranger);
    expectErr(await getFilePermissions({ fileId: file.id }), "FORBIDDEN");
    actAsAnonymous();
    expectErr(await getFilePermissions({ fileId: file.id }), "UNAUTHORIZED");
  });
});

describe("leaveShare", () => {
  it("drops only the caller's own direct grant", async () => {
    const owner = await createUser();
    const me = await createUser();
    const other = await createUser();
    actAs(admin);
    const { groupId } = expectOk(await createGroup({ name: `Leavers ${Date.now()}` }));
    expectOk(await addGroupMember({ groupId, userId: me.id }));

    actAs(owner);
    const direct = await uploadFile();
    const viaGroup = await uploadFile();
    expectOk(await grantFileRole({ fileId: direct.id, targetUserId: me.id, role: "EDITOR" }));
    expectOk(await grantFileRole({ fileId: direct.id, targetUserId: other.id, role: "VIEWER" }));
    expectOk(await grantGroupRole({ fileId: viaGroup.id, groupId, role: "VIEWER" }));

    actAs(me);
    expect(expectOk(await leaveShare({ fileId: direct.id }))).toEqual({ success: true });
    expect(await getCachedAccess(accessUser(me), direct.id)).toBeNull();
    expect(await getCachedAccess(accessUser(other), direct.id)).toBe("VIEWER");
    const [audit] = await auditRows("role.leave_file", direct.id);
    expect(audit.actorId).toBe(me.id);

    // Group shares are left through the group, not here.
    expectOk(await leaveShare({ fileId: viaGroup.id }));
    expect(await getCachedAccess(accessUser(me), viaGroup.id)).toBe("VIEWER");
    expect(await auditRows("role.leave_file", viaGroup.id)).toHaveLength(0);

    expectErr(await leaveShare({ fileId: "" }), "BAD_REQUEST");
    actAsAnonymous();
    expectErr(await leaveShare({ fileId: direct.id }), "UNAUTHORIZED");
  });
});
