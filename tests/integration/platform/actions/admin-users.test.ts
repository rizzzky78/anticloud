import { beforeAll, describe, expect, it } from "vitest";
import {
  createUserAccount,
  deleteUserAccount,
  resetUserPassword,
  setUserDisabled,
  signOutUserEverywhere,
} from "@/actions/admin-users";
import { getUsers, searchUsers, setUserQuota } from "@/actions/users";
import { setSystemRole } from "@/actions/roles";
import { getCurrentUser } from "@/lib/auth-context";
import { db } from "@/lib/db";
import {
  TEST_PASSWORD,
  actAs,
  actAsAnonymous,
  createUser,
  expectErr,
  expectOk,
  signInCookies,
  uploadFile,
  type TestUser,
} from "../../../helpers";
import { sessionFor } from "../../../helpers/platform-auth";

const NEW_PASSWORD = "Admin-Set-Password-77";

let superadmin: TestUser;
let admin: TestUser;
let viewer: TestUser;
let guest: TestUser;

beforeAll(async () => {
  superadmin = await createUser({ role: "SUPERADMIN" });
  admin = await createUser({ role: "ADMIN" });
  viewer = await createUser({ role: "VIEWER" });
  guest = await createUser({ role: "GUEST" });
});

function newAccount(overrides: Record<string, unknown> = {}) {
  const u = `acct_${Math.random().toString(36).slice(2, 8)}`;
  return { name: "New Person", email: `${u}@Example.test`, username: u, password: TEST_PASSWORD, ...overrides };
}

describe("actions/admin-users guards", () => {
  it("rejects anonymous callers with UNAUTHORIZED", async () => {
    actAsAnonymous();
    expectErr(await createUserAccount(newAccount()), "UNAUTHORIZED");
    expectErr(await setUserDisabled({ userId: viewer.id, disabled: true }), "UNAUTHORIZED");
    expectErr(await signOutUserEverywhere({ userId: viewer.id }), "UNAUTHORIZED");
    expectErr(await resetUserPassword({ userId: viewer.id, password: NEW_PASSWORD }), "UNAUTHORIZED");
    expectErr(await deleteUserAccount({ userId: viewer.id, transferToUserId: null }), "UNAUTHORIZED");
  });

  it.each([
    ["VIEWER", () => viewer],
    ["GUEST", () => guest],
  ])("rejects %s callers with FORBIDDEN", async (_role, who) => {
    actAs(who());
    expectErr(await createUserAccount(newAccount()), "FORBIDDEN");
    expectErr(await setUserDisabled({ userId: admin.id, disabled: true }), "FORBIDDEN");
    expectErr(await signOutUserEverywhere({ userId: admin.id }), "FORBIDDEN");
    expectErr(await resetUserPassword({ userId: admin.id, password: NEW_PASSWORD }), "FORBIDDEN");
    expectErr(await deleteUserAccount({ userId: admin.id, transferToUserId: null }), "FORBIDDEN");
  });

  it("refuses to act on the caller's own account", async () => {
    actAs(admin);
    expectErr(await setUserDisabled({ userId: admin.id, disabled: true }), "BAD_REQUEST", /own account/);
    expectErr(await signOutUserEverywhere({ userId: admin.id }), "BAD_REQUEST", /own account/);
    expectErr(await resetUserPassword({ userId: admin.id, password: NEW_PASSWORD }), "BAD_REQUEST");
    expectErr(await deleteUserAccount({ userId: admin.id, transferToUserId: null }), "BAD_REQUEST");
  });

  it("returns NOT_FOUND for an unknown target", async () => {
    actAs(admin);
    expectErr(await setUserDisabled({ userId: "missing", disabled: true }), "NOT_FOUND", "User not found");
    expectErr(await signOutUserEverywhere({ userId: "missing" }), "NOT_FOUND");
    expectErr(await resetUserPassword({ userId: "missing", password: NEW_PASSWORD }), "NOT_FOUND");
    expectErr(await deleteUserAccount({ userId: "missing", transferToUserId: null }), "NOT_FOUND");
  });

  it("lets only a superadmin manage a superadmin", async () => {
    const otherSuper = await createUser({ role: "SUPERADMIN" });
    actAs(admin);
    expectErr(await setUserDisabled({ userId: otherSuper.id, disabled: true }), "FORBIDDEN", /superadmin/);
    expectErr(await signOutUserEverywhere({ userId: otherSuper.id }), "FORBIDDEN");
    expectErr(await resetUserPassword({ userId: otherSuper.id, password: NEW_PASSWORD }), "FORBIDDEN");
    expectErr(await deleteUserAccount({ userId: otherSuper.id, transferToUserId: null }), "FORBIDDEN");

    actAs(superadmin);
    expectOk(await signOutUserEverywhere({ userId: otherSuper.id }));
  });

  it("validates payloads", async () => {
    actAs(admin);
    expectErr(await setUserDisabled({ userId: viewer.id }), "BAD_REQUEST");
    expectErr(await setUserDisabled({ userId: "", disabled: true }), "BAD_REQUEST");
    expectErr(await setUserDisabled({ userId: viewer.id, disabled: true, reason: "x".repeat(281) }), "BAD_REQUEST");
    expectErr(await resetUserPassword({ userId: viewer.id, password: "short" }), "BAD_REQUEST", /at least 12/);
    expectErr(await deleteUserAccount({ userId: viewer.id }), "BAD_REQUEST");
    expectErr(await signOutUserEverywhere(null), "BAD_REQUEST");
  });
});

describe("actions/admin-users createUserAccount", () => {
  it("creates a verified account with a usable password and audits it", async () => {
    actAs(admin);
    const input = newAccount({ role: "GUEST", username: "  New.Person_1 " });
    const { userId } = expectOk(await createUserAccount(input));

    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row).toMatchObject({
      email: input.email.toLowerCase(),
      username: "new.person_1",
      displayUsername: "new.person_1",
      role: "GUEST",
      emailVerified: true,
    });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "user.create", targetId: userId } });
    expect(audit.actorId).toBe(admin.id);
    expect(audit.metadata).toEqual({ email: input.email.toLowerCase(), role: "GUEST" });

    expect(Object.keys(await signInCookies("new.person_1", TEST_PASSWORD))).toContain("better-auth.session_token");
  });

  it("defaults to VIEWER and allows an account without a username", async () => {
    actAs(admin);
    const { userId } = expectOk(await createUserAccount(newAccount({ username: undefined })));
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.role).toBe("VIEWER");
    expect(row.username).toBeNull();
  });

  it("rejects duplicate email and username with CONFLICT", async () => {
    actAs(admin);
    expectErr(await createUserAccount(newAccount({ email: viewer.email.toUpperCase() })), "CONFLICT", "Email is already in use");
    expectErr(await createUserAccount(newAccount({ username: viewer.username })), "CONFLICT", "Username is already taken");
  });

  it("validates name, email, username and password", async () => {
    actAs(admin);
    expectErr(await createUserAccount(newAccount({ name: "   " })), "BAD_REQUEST", /Name is required/);
    expectErr(await createUserAccount(newAccount({ email: "nope" })), "BAD_REQUEST", /valid email/);
    expectErr(await createUserAccount(newAccount({ username: "a!" })), "BAD_REQUEST", /Username/);
    expectErr(await createUserAccount(newAccount({ username: "ab" })), "BAD_REQUEST", /Username/);
    expectErr(await createUserAccount(newAccount({ password: "short" })), "BAD_REQUEST", /at least 12/);
    expectErr(await createUserAccount(newAccount({ password: "x".repeat(129) })), "BAD_REQUEST");
    expectErr(await createUserAccount(newAccount({ role: "EDITOR" })), "BAD_REQUEST");
  });

  it("lets only a superadmin create a superadmin", async () => {
    actAs(admin);
    expectErr(await createUserAccount(newAccount({ role: "SUPERADMIN" })), "FORBIDDEN", /superadmin/);
    actAs(superadmin);
    const { userId } = expectOk(await createUserAccount(newAccount({ role: "SUPERADMIN" })));
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).role).toBe("SUPERADMIN");
  });
});

describe("actions/admin-users disable / enable", () => {
  it("disabling revokes every session, blocks sign-in and is audited with the reason", async () => {
    const target = await createUser();
    const phone = await signInCookies(target.username);
    actAs(admin);
    expect(expectOk(await setUserDisabled({ userId: target.id, disabled: true, reason: " left the team " }))).toEqual({
      userId: target.id,
      disabled: true,
    });

    const row = await db.user.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.disabledAt).toBeInstanceOf(Date);
    expect(row.disabledReason).toBe("left the team");
    expect(await sessionFor(target.cookies)).toBeNull();
    expect(await sessionFor(phone)).toBeNull();
    await expect(signInCookies(target.username)).rejects.toThrow(/403/);

    actAs(target);
    expect(await getCurrentUser()).toBeNull();

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "user.disable", targetId: target.id } });
    expect(audit.metadata).toEqual({ reason: "left the team" });
  });

  it("re-enabling clears the reason and allows sign-in again", async () => {
    const target = await createUser();
    actAs(admin);
    expectOk(await setUserDisabled({ userId: target.id, disabled: true }));
    expectOk(await setUserDisabled({ userId: target.id, disabled: false, reason: "ignored" }));

    const row = await db.user.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.disabledAt).toBeNull();
    expect(row.disabledReason).toBeNull();
    expect(Object.keys(await signInCookies(target.username))).toContain("better-auth.session_token");
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "user.enable", targetId: target.id } });
    expect(audit.metadata).toEqual({});
  });
});

describe("actions/admin-users sessions and password", () => {
  it("signOutUserEverywhere ends the target's sessions and is audited", async () => {
    const target = await createUser();
    actAs(admin);
    expect(expectOk(await signOutUserEverywhere({ userId: target.id }))).toEqual({ userId: target.id });
    expect(await sessionFor(target.cookies)).toBeNull();
    expect(await db.auditLog.count({ where: { action: "user.revoke_sessions", targetId: target.id, actorId: admin.id } })).toBe(1);
  });

  it("resetUserPassword sets a new password, signs out everywhere and is audited", async () => {
    const target = await createUser();
    actAs(admin);
    expectOk(await resetUserPassword({ userId: target.id, password: NEW_PASSWORD }));
    expect(await sessionFor(target.cookies)).toBeNull();
    await expect(signInCookies(target.username, TEST_PASSWORD)).rejects.toThrow(/401/);
    expect(Object.keys(await signInCookies(target.username, NEW_PASSWORD))).toContain("better-auth.session_token");
    expect(await db.auditLog.count({ where: { action: "user.reset_password", targetId: target.id } })).toBe(1);
  });

  it("resetUserPassword creates a credential account when the user has none", async () => {
    const target = await createUser();
    await db.account.deleteMany({ where: { userId: target.id } });
    actAs(admin);
    expectOk(await resetUserPassword({ userId: target.id, password: NEW_PASSWORD }));
    const account = await db.account.findFirstOrThrow({ where: { userId: target.id } });
    expect(account).toMatchObject({ providerId: "credential", accountId: target.id });
    expect(Object.keys(await signInCookies(target.username, NEW_PASSWORD))).toContain("better-auth.session_token");
  });
});

describe("actions/admin-users deleteUserAccount", () => {
  it("deletes without transfer, leaving the files unowned", async () => {
    const target = await createUser();
    actAs(target);
    const file = await uploadFile({ name: "orphan.txt" });

    actAs(admin);
    const result = expectOk(await deleteUserAccount({ userId: target.id, transferToUserId: null }));
    expect(result).toEqual({ userId: target.id, filesTransferred: 0, foldersTransferred: 0 });
    expect(await db.user.findUnique({ where: { id: target.id } })).toBeNull();
    expect((await db.file.findUniqueOrThrow({ where: { id: file.id } })).ownerId).toBeNull();
    expect(await sessionFor(target.cookies)).toBeNull();

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "user.delete", targetId: target.id } });
    expect(audit.metadata).toEqual({
      email: target.email,
      transferToUserId: null,
      filesTransferred: 0,
      foldersTransferred: 0,
    });
  });

  it("transfers files and folders to the recipient and drops their redundant grants", async () => {
    const target = await createUser();
    const recipient = await createUser();
    actAs(target);
    const a = await uploadFile({ name: "a.txt", folderPath: "/projects" });
    const b = await uploadFile({ name: "b.txt" });
    await db.filePermission.create({ data: { fileId: a.id, userId: recipient.id, role: "EDITOR" } });
    const folders = await db.folder.count({ where: { ownerId: target.id } });

    actAs(admin);
    const result = expectOk(await deleteUserAccount({ userId: target.id, transferToUserId: recipient.id }));
    expect(result).toEqual({ userId: target.id, filesTransferred: 2, foldersTransferred: folders });
    const owners = await db.file.findMany({ where: { id: { in: [a.id, b.id] } }, select: { ownerId: true } });
    expect(owners.every((f) => f.ownerId === recipient.id)).toBe(true);
    expect(await db.folder.count({ where: { ownerId: recipient.id } })).toBe(folders);
    expect(await db.filePermission.count({ where: { userId: recipient.id } })).toBe(0);
  });

  it("validates the transfer recipient", async () => {
    const target = await createUser();
    const disabled = await createUser();
    await db.user.update({ where: { id: disabled.id }, data: { disabledAt: new Date() } });
    actAs(admin);
    expectErr(await deleteUserAccount({ userId: target.id, transferToUserId: target.id }), "BAD_REQUEST", "Choose a different user");
    expectErr(await deleteUserAccount({ userId: target.id, transferToUserId: "missing" }), "NOT_FOUND", /recipient/);
    expectErr(await deleteUserAccount({ userId: target.id, transferToUserId: disabled.id }), "BAD_REQUEST", /disabled/);
    expect(await db.user.findUnique({ where: { id: target.id } })).not.toBeNull();
  });
});

describe("actions/users getUsers + setUserQuota", () => {
  it("lists users with usage and quota fields for admins only", async () => {
    actAsAnonymous();
    expectErr(await getUsers(), "FORBIDDEN");
    actAs(viewer);
    expectErr(await getUsers(), "FORBIDDEN");

    actAs(viewer);
    await uploadFile({ name: "usage.txt", content: "12345" });
    actAs(admin);
    const users = expectOk(await getUsers());
    const me = users.find((u) => u.id === viewer.id)!;
    expect(me).toMatchObject({
      email: viewer.email,
      role: "VIEWER",
      disabledAt: null,
      twoFactorEnabled: false,
      storageQuotaSetting: null,
      storageQuotaEffective: null,
    });
    expect(BigInt(me.storageUsed)).toBeGreaterThanOrEqual(BigInt(5));
    // Newest first.
    const created = users.map((u) => u.createdAt.getTime());
    expect([...created].sort((x, y) => y - x)).toEqual(created);
  });

  it("sets, clears and unlimits a quota with an audit entry", async () => {
    const target = await createUser();
    actAs(admin);
    expectOk(await setUserQuota({ userId: target.id, quotaMb: 10 }));
    expect((await db.user.findUniqueOrThrow({ where: { id: target.id } })).storageQuota).toBe(BigInt(10 * 1024 * 1024));
    let row = expectOk(await getUsers()).find((u) => u.id === target.id)!;
    expect(row.storageQuotaSetting).toBe(String(10 * 1024 * 1024));
    expect(row.storageQuotaEffective).toBe(String(10 * 1024 * 1024));

    expectOk(await setUserQuota({ userId: target.id, quotaMb: 0 }));
    row = expectOk(await getUsers()).find((u) => u.id === target.id)!;
    expect(row.storageQuotaSetting).toBe("0");
    expect(row.storageQuotaEffective).toBeNull();

    expectOk(await setUserQuota({ userId: target.id, quotaMb: null }));
    expect((await db.user.findUniqueOrThrow({ where: { id: target.id } })).storageQuota).toBeNull();
    const audits = await db.auditLog.findMany({ where: { action: "user.set_quota", targetId: target.id }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => a.metadata)).toEqual([{ quotaMb: 10 }, { quotaMb: 0 }, { quotaMb: null }]);
  });

  it("guards and validates quota changes", async () => {
    actAs(viewer);
    expectErr(await setUserQuota({ userId: viewer.id, quotaMb: 1 }), "FORBIDDEN");
    actAs(admin);
    expectErr(await setUserQuota({ userId: "missing", quotaMb: 1 }), "NOT_FOUND");
    expectErr(await setUserQuota({ userId: viewer.id, quotaMb: -1 }), "BAD_REQUEST");
    expectErr(await setUserQuota({ userId: viewer.id, quotaMb: 1.5 }), "BAD_REQUEST");
    expectErr(await setUserQuota({ userId: superadmin.id, quotaMb: 1 }), "FORBIDDEN", /superadmin/);
    actAs(superadmin);
    expectOk(await setUserQuota({ userId: superadmin.id, quotaMb: 1 }));
    const row = expectOk(await getUsers()).find((u) => u.id === superadmin.id)!;
    expect(row.storageQuotaEffective).toBeNull(); // superadmins are never limited
  });
});

describe("actions/roles setSystemRole", () => {
  it("changes a role, applies it to live sessions and audits old/new", async () => {
    const target = await createUser();
    actAs(admin);
    expectOk(await setSystemRole({ userId: target.id, newRole: "GUEST" }));
    expect((await sessionFor(target.cookies))?.user.role).toBe("GUEST");
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "role.set_system", targetId: target.id } });
    expect(audit.metadata).toEqual({ oldRole: "VIEWER", newRole: "GUEST" });
  });

  it("refuses self-changes, non-admins, superadmin escalation by admins and unknown users", async () => {
    const target = await createUser();
    actAsAnonymous();
    expectErr(await setSystemRole({ userId: target.id, newRole: "ADMIN" }), "FORBIDDEN");
    actAs(viewer);
    expectErr(await setSystemRole({ userId: target.id, newRole: "ADMIN" }), "FORBIDDEN");
    actAs(admin);
    expectErr(await setSystemRole({ userId: admin.id, newRole: "SUPERADMIN" }), "FORBIDDEN", /own role/);
    expectErr(await setSystemRole({ userId: target.id, newRole: "SUPERADMIN" }), "FORBIDDEN", /superadmin/);
    expectErr(await setSystemRole({ userId: superadmin.id, newRole: "VIEWER" }), "FORBIDDEN", /superadmin/);
    expectErr(await setSystemRole({ userId: "missing", newRole: "VIEWER" }), "NOT_FOUND");
    expectErr(await setSystemRole({ userId: target.id, newRole: "EDITOR" }), "BAD_REQUEST");
  });

  it("lets a superadmin grant superadmin", async () => {
    const target = await createUser();
    actAs(superadmin);
    expectOk(await setSystemRole({ userId: target.id, newRole: "SUPERADMIN" }));
    expect((await db.user.findUniqueOrThrow({ where: { id: target.id } })).role).toBe("SUPERADMIN");
  });
});

describe("actions/users searchUsers", () => {
  it("requires a session", async () => {
    actAsAnonymous();
    expectErr(await searchUsers("abc"), "UNAUTHORIZED");
  });

  it("returns nothing for queries shorter than two characters", async () => {
    actAs(guest);
    expect(expectOk(await searchUsers(" a "))).toEqual([]);
    expect(expectOk(await searchUsers(""))).toEqual([]);
  });

  it("matches name, email and username case-insensitively with public fields only", async () => {
    const target = await createUser({ username: "zebra_finder", name: "Quentin Quasar", email: "qq-unique@example.test" });
    actAs(viewer);
    for (const q of ["ZEBRA_F", "quasar", "QQ-UNIQUE@"]) {
      const results = expectOk(await searchUsers(q));
      expect(results.map((r) => r.id)).toEqual([target.id]);
      expect(Object.keys(results[0]).sort()).toEqual(["email", "id", "image", "name", "role", "username"]);
    }
  });

  it("caps results at 10 and rejects oversized queries", async () => {
    await Promise.all(Array.from({ length: 11 }, (_, i) => createUser({ username: `bulkmatch_${i}` })));
    actAs(viewer);
    expect(expectOk(await searchUsers("bulkmatch"))).toHaveLength(10);
    expectErr(await searchUsers("x".repeat(201)), "BAD_REQUEST");
  });
});
