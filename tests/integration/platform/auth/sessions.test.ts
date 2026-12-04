import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { hashPassword, refreshUserSessions, revokeAllUserSessions } from "@/lib/auth-admin";
import { actAs, actAsAnonymous, createUser, readJson, signInCookies } from "../../../helpers";
import { authGetPath, authPostJson, sessionFor } from "../../../helpers/platform-auth";

type AuthError = { code?: string; message?: string };
const NEW_PASSWORD = "Brand-New-Password-42";

describe("auth: password change and session revocation", () => {
  it("changes the password, audits it and invalidates the old one", async () => {
    const user = await createUser();
    actAs(user);
    const res = await authPostJson("/change-password", { currentPassword: user.password, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(await db.auditLog.count({ where: { action: "auth.password_change", actorId: user.id } })).toBe(1);

    await expect(signInCookies(user.username, user.password)).rejects.toThrow(/401/);
    expect(Object.keys(await signInCookies(user.username, NEW_PASSWORD))).toContain("better-auth.session_token");
  });

  it("rejects a wrong current password and a too-short new one", async () => {
    const user = await createUser();
    actAs(user);
    const wrong = await authPostJson("/change-password", { currentPassword: "Wrong-Password-1", newPassword: NEW_PASSWORD });
    expect(wrong.status).toBe(400);
    expect((await readJson<AuthError>(wrong)).code).toBe("INVALID_PASSWORD");

    actAs(user);
    const short = await authPostJson("/change-password", { currentPassword: user.password, newPassword: "short" });
    expect(short.status).toBe(400);
    expect((await readJson<AuthError>(short)).code).toBe("PASSWORD_TOO_SHORT");
    expect(await db.auditLog.count({ where: { action: "auth.password_change", actorId: user.id } })).toBe(0);
  });

  it("requires a session to change the password", async () => {
    actAsAnonymous();
    const res = await authPostJson("/change-password", { currentPassword: "x".repeat(12), newPassword: NEW_PASSWORD });
    expect(res.status).toBe(401);
  });

  it("revokeOtherSessions on password change signs out the other devices", async () => {
    const user = await createUser();
    const laptop = await signInCookies(user.username);
    actAs(user);
    const res = await authPostJson("/change-password", {
      currentPassword: user.password,
      newPassword: NEW_PASSWORD,
      revokeOtherSessions: true,
    });
    expect(res.status).toBe(200);
    expect(await sessionFor(laptop)).toBeNull();
  });

  it("revoke-sessions signs the user out everywhere and is audited", async () => {
    const user = await createUser();
    const phone = await signInCookies(user.username);
    expect((await sessionFor(phone))?.user.id).toBe(user.id);

    actAs(user);
    const res = await authPostJson("/revoke-sessions", {});
    expect(res.status).toBe(200);
    expect(await sessionFor(phone)).toBeNull();
    expect(await sessionFor(user.cookies)).toBeNull();
    expect(await db.auditLog.count({ where: { action: "auth.revoke_sessions", actorId: user.id } })).toBe(1);
  });

  it("revoke-other-sessions keeps the current session", async () => {
    const user = await createUser();
    const phone = await signInCookies(user.username);
    actAs(user);
    const res = await authPostJson("/revoke-other-sessions", {});
    expect(res.status).toBe(200);
    expect(await sessionFor(phone)).toBeNull();
    expect((await sessionFor(user.cookies))?.user.id).toBe(user.id);
    expect(await db.auditLog.count({ where: { action: "auth.revoke_sessions", actorId: user.id } })).toBe(1);
  });

  it("get-session reflects the signed-in user over the route handler", async () => {
    const user = await createUser({ role: "ADMIN" });
    actAs(user);
    const res = await authGetPath("/get-session");
    expect(res.status).toBe(200);
    const data = await readJson<{ user: { id: string; role: string } }>(res);
    expect(data.user).toMatchObject({ id: user.id, role: "ADMIN" });
  });
});

describe("lib/auth-context getCurrentUser", () => {
  it("returns null for anonymous callers and for unknown session tokens", async () => {
    actAsAnonymous();
    expect(await getCurrentUser()).toBeNull();
    actAs({ cookies: { "better-auth.session_token": "forged.token" } } as never);
    expect(await getCurrentUser()).toBeNull();
  });

  it("returns the session for a signed-in user", async () => {
    const user = await createUser({ role: "GUEST" });
    actAs(user);
    const session = await getCurrentUser();
    expect(session?.user).toMatchObject({ id: user.id, role: "GUEST", email: user.email });
  });

  it("sees a role change immediately once sessions are refreshed (cookie cache bypassed)", async () => {
    const user = await createUser();
    actAs(user);
    expect((await getCurrentUser())?.user.role).toBe("VIEWER");
    await db.user.update({ where: { id: user.id }, data: { role: "ADMIN" } });
    await refreshUserSessions(user.id);
    expect((await getCurrentUser())?.user.role).toBe("ADMIN");
  });

  it("refuses a live session whose user snapshot is disabled", async () => {
    const user = await createUser();
    actAs(user);
    await db.user.update({ where: { id: user.id }, data: { disabledAt: new Date() } });
    await refreshUserSessions(user.id);
    // The session itself still exists in Redis...
    expect((await sessionFor(user.cookies))?.user.id).toBe(user.id);
    // ...but the security gate does not honour it.
    expect(await getCurrentUser()).toBeNull();
  });
});

describe("lib/auth-admin", () => {
  it("revokeAllUserSessions ends every session of that user only", async () => {
    const user = await createUser();
    const other = await createUser();
    const second = await signInCookies(user.username);
    await revokeAllUserSessions(user.id);
    expect(await sessionFor(user.cookies)).toBeNull();
    expect(await sessionFor(second)).toBeNull();
    expect((await sessionFor(other.cookies))?.user.id).toBe(other.id);
  });

  it("refreshUserSessions is a no-op for an unknown user", async () => {
    await expect(refreshUserSessions("does-not-exist")).resolves.toBeUndefined();
  });

  it("hashPassword produces a hash Better-Auth accepts at sign-in", async () => {
    const user = await createUser();
    const hash = await hashPassword(NEW_PASSWORD);
    expect(hash).not.toContain(NEW_PASSWORD);
    expect(await hashPassword(NEW_PASSWORD)).not.toBe(hash); // salted
    await db.account.updateMany({ where: { userId: user.id, providerId: "credential" }, data: { password: hash } });
    expect(Object.keys(await signInCookies(user.username, NEW_PASSWORD))).toContain("better-auth.session_token");
  });
});
