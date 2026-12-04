import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { actAs, actAsAnonymous, createUser, readJson, type TestUser } from "../../../helpers";
import {
  authPostJson,
  jarCookies,
  secretFromTotpUri,
  sessionCookie,
  sessionFor,
  setClientIp,
  totpCode,
  twoFactorCookie,
  wrongTotpCode,
} from "../../../helpers/platform-auth";

type AuthError = { code?: string; message?: string };

/** Enable + verify TOTP for `user`; returns the secret and backup codes. */
async function enrol(user: TestUser) {
  actAs(user);
  const res = await authPostJson("/two-factor/enable", { password: user.password });
  expect(res.status).toBe(200);
  const { totpURI, backupCodes } = await readJson<{ totpURI: string; backupCodes: string[] }>(res);
  const secret = secretFromTotpUri(totpURI);
  const verify = await authPostJson("/two-factor/verify-totp", { code: totpCode(secret) });
  expect(verify.status).toBe(200);
  // Enabling replaces the session; keep the fresh cookies for later calls.
  user.cookies = jarCookies();
  return { secret, backupCodes, totpURI };
}

/** Password step of a sign-in for a 2FA account; leaves the pending cookie in the jar. */
async function startSignIn(user: TestUser, ip?: string) {
  actAsAnonymous();
  if (ip) setClientIp(ip);
  const res = await authPostJson("/sign-in/username", { username: user.username, password: user.password });
  expect(res.status).toBe(200);
  return readJson<{ twoFactorRedirect?: boolean; twoFactorMethods?: string[] }>(res);
}

describe("auth: two-factor (TOTP + backup codes)", () => {
  it("enable requires the account password", async () => {
    const user = await createUser();
    actAs(user);
    const res = await authPostJson("/two-factor/enable", { password: "Not-The-Password-1" });
    expect(res.status).toBe(400);
    expect((await readJson<AuthError>(res)).code).toBe("INVALID_PASSWORD");
    expect(await db.twoFactor.count({ where: { userId: user.id } })).toBe(0);
  });

  it("enable requires a session", async () => {
    actAsAnonymous();
    const res = await authPostJson("/two-factor/enable", { password: "whatever-password" });
    expect(res.status).toBe(401);
  });

  it("enable issues a TOTP URI and 10 backup codes but only verification turns 2FA on", async () => {
    const user = await createUser();
    actAs(user);
    const res = await authPostJson("/two-factor/enable", { password: user.password });
    const { totpURI, backupCodes } = await readJson<{ totpURI: string; backupCodes: string[] }>(res);
    expect(totpURI).toMatch(/^otpauth:\/\/totp\/Anticloud:/);
    expect(new URL(totpURI).searchParams.get("issuer")).toBe("Anticloud");
    expect(backupCodes).toHaveLength(10);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorEnabled).toBe(false);
    expect(await db.auditLog.count({ where: { action: "auth.2fa_enable", actorId: user.id } })).toBe(1);

    // The stored secret is encrypted, never the raw value from the URI.
    const row = await db.twoFactor.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.secret).not.toBe(secretFromTotpUri(totpURI).toString());

    const secret = secretFromTotpUri(totpURI);
    const bad = await authPostJson("/two-factor/verify-totp", { code: wrongTotpCode(secret) });
    expect(bad.status).toBe(401);
    expect((await readJson<AuthError>(bad)).code).toBe("INVALID_CODE");
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorEnabled).toBe(false);

    const ok = await authPostJson("/two-factor/verify-totp", { code: totpCode(secret) });
    expect(ok.status).toBe(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorEnabled).toBe(true);
    expect(await db.auditLog.count({ where: { action: "auth.2fa_verified", actorId: user.id } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "auth.2fa_failed" } })).toBeGreaterThanOrEqual(1);
  });

  it("sign-in then stops at a pending two-factor challenge without a session", async () => {
    const user = await createUser();
    await enrol(user);
    const body = await startSignIn(user, "198.51.100.70");
    expect(body.twoFactorRedirect).toBe(true);
    expect(body.twoFactorMethods).toEqual(["totp"]);
    expect(sessionCookie()).toBeUndefined();
    expect(twoFactorCookie()).toBeTruthy();
    expect(await sessionFor(jarCookies())).toBeNull();
    // The password step alone is not a sign-in: it is audited as pending.
    expect(
      await db.auditLog.findMany({ where: { ip: "198.51.100.70" }, select: { action: true, actorId: true } }),
    ).toEqual([{ action: "auth.sign_in_2fa_pending", actorId: user.id }]);
  });

  it("completes the challenge with a valid TOTP code", async () => {
    const user = await createUser();
    const { secret } = await enrol(user);
    await startSignIn(user);
    const res = await authPostJson("/two-factor/verify-totp", { code: totpCode(secret) });
    expect(res.status).toBe(200);
    expect(sessionCookie()).toBeTruthy();
    expect((await sessionFor(jarCookies()))?.user.id).toBe(user.id);
  });

  it("rejects verification without a pending challenge or session", async () => {
    actAsAnonymous();
    const res = await authPostJson("/two-factor/verify-totp", { code: "123456" });
    expect(res.status).toBe(401);
  });

  it("completes the challenge with a backup code exactly once", async () => {
    const user = await createUser();
    const { backupCodes } = await enrol(user);
    await startSignIn(user);
    const res = await authPostJson("/two-factor/verify-backup-code", { code: backupCodes[0] });
    expect(res.status).toBe(200);
    expect((await sessionFor(jarCookies()))?.user.id).toBe(user.id);

    await startSignIn(user);
    const reused = await authPostJson("/two-factor/verify-backup-code", { code: backupCodes[0] });
    expect(reused.status).toBe(401);
    expect(sessionCookie()).toBeUndefined();

    const next = await authPostJson("/two-factor/verify-backup-code", { code: backupCodes[1] });
    expect(next.status).toBe(200);
  });

  it("throttles the pending challenge after 5 wrong codes, even for a valid code", async () => {
    const user = await createUser();
    const { secret } = await enrol(user);
    await startSignIn(user);
    for (let i = 0; i < 5; i++) {
      const res = await authPostJson("/two-factor/verify-totp", { code: wrongTotpCode(secret) });
      expect(res.status).toBe(401);
    }
    const blocked = await authPostJson("/two-factor/verify-totp", { code: totpCode(secret) });
    expect(blocked.status).toBe(429);
    expect(sessionCookie()).toBeUndefined();
    const backup = await authPostJson("/two-factor/verify-backup-code", { code: "anything" });
    expect(backup.status).toBe(429);
    expect(await db.auditLog.count({ where: { action: "auth.2fa_failed", actorId: null } })).toBeGreaterThanOrEqual(5);

    // A fresh password sign-in gets a new challenge cookie, hence a new bucket.
    await startSignIn(user);
    const fresh = await authPostJson("/two-factor/verify-totp", { code: totpCode(secret) });
    expect(fresh.status).toBe(200);
  });

  it("disable requires the password, turns 2FA off and restores plain sign-in", async () => {
    const user = await createUser();
    await enrol(user);
    actAs(user);
    const wrong = await authPostJson("/two-factor/disable", { password: "Not-The-Password-1" });
    expect(wrong.status).toBe(400);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorEnabled).toBe(true);

    actAs(user);
    const res = await authPostJson("/two-factor/disable", { password: user.password });
    expect(res.status).toBe(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).twoFactorEnabled).toBe(false);
    expect(await db.twoFactor.count({ where: { userId: user.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "auth.2fa_disable", actorId: user.id } })).toBe(1);

    const body = await startSignIn(user);
    expect(body.twoFactorRedirect).toBeUndefined();
    expect(sessionCookie()).toBeTruthy();
  });
});
