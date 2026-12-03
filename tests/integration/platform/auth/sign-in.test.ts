import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { actAsAnonymous, createUser, readJson } from "../../../helpers";
import { authPostJson, sessionCookie, sessionFor, jarCookies, setClientIp } from "../../../helpers/platform-auth";

type AuthError = { code?: string; message?: string };

async function attempt(path: "/sign-in/username" | "/sign-in/email", body: Record<string, string>, ip?: string) {
  actAsAnonymous();
  if (ip) setClientIp(ip);
  return authPostJson(path, body);
}

describe("auth: sign-in", () => {
  it("signs in by username and returns a working session", async () => {
    const user = await createUser();
    const res = await attempt("/sign-in/username", { username: user.username, password: user.password }, "198.51.100.50");
    expect(res.status).toBe(200);
    expect(sessionCookie()).toBeTruthy();
    const session = await sessionFor(jarCookies());
    expect(session?.user.id).toBe(user.id);

    const entry = await db.auditLog.findFirstOrThrow({
      where: { action: "auth.sign_in", actorId: user.id },
      orderBy: { createdAt: "desc" },
    });
    expect(entry.targetId).toBe(user.id);
    expect(entry.metadata).toEqual({});
  });

  it("signs in by username case-insensitively", async () => {
    const user = await createUser();
    const res = await attempt("/sign-in/username", { username: user.username.toUpperCase(), password: user.password });
    expect(res.status).toBe(200);
  });

  it("signs in by email", async () => {
    const user = await createUser();
    const res = await attempt("/sign-in/email", { email: user.email, password: user.password });
    expect(res.status).toBe(200);
    expect((await sessionFor(jarCookies()))?.user.id).toBe(user.id);
  });

  it("rejects a wrong password with 401 and audits the failure with the identifier", async () => {
    const user = await createUser();
    const res = await attempt("/sign-in/username", { username: user.username, password: "Wrong-Password-123" }, "198.51.100.51");
    expect(res.status).toBe(401);
    expect((await readJson<AuthError>(res)).code).toBe("INVALID_USERNAME_OR_PASSWORD");
    expect(sessionCookie()).toBeUndefined();

    const entry = await db.auditLog.findFirstOrThrow({
      where: { action: "auth.sign_in_failed", metadata: { path: ["identifier"], equals: user.username } },
    });
    expect(entry.actorId).toBeNull();
    expect(entry.ip).toBe("198.51.100.51");
  });

  it("rejects an unknown account without revealing whether it exists", async () => {
    const res = await attempt("/sign-in/username", { username: "ghost_user", password: "Wrong-Password-123" });
    expect(res.status).toBe(401);
    expect((await readJson<AuthError>(res)).code).toBe("INVALID_USERNAME_OR_PASSWORD");

    const byEmail = await attempt("/sign-in/email", { email: "ghost@example.test", password: "Wrong-Password-123" });
    expect(byEmail.status).toBe(401);
    expect((await readJson<AuthError>(byEmail)).code).toBe("INVALID_EMAIL_OR_PASSWORD");
  });

  it("throttles an account after 10 failures in 15 minutes, even with the right password", async () => {
    const user = await createUser();
    for (let i = 0; i < 10; i++) {
      // Rotating the client address buys no extra guesses: the key is the account.
      const res = await attempt("/sign-in/username", { username: user.username, password: `Wrong-Password-${i}xx` }, `198.51.100.${100 + i}`);
      expect(res.status).toBe(401);
    }
    const blocked = await attempt("/sign-in/username", { username: user.username, password: user.password });
    expect(blocked.status).toBe(429);
    expect((await readJson<AuthError>(blocked)).message).toMatch(/Too many failed attempts/);
    expect(sessionCookie()).toBeUndefined();

    // Same account, different spelling of the identifier: same bucket.
    const padded = await attempt("/sign-in/username", { username: `  ${user.username.toUpperCase()} `, password: user.password });
    expect(padded.status).toBe(429);

    const ttl = await redis.pttl(`ratelimit:signin:${user.username}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  it("keeps other accounts usable while one is throttled", async () => {
    const victim = await createUser();
    const other = await createUser();
    for (let i = 0; i < 10; i++) {
      await attempt("/sign-in/username", { username: victim.username, password: `Wrong-Password-${i}xx` });
    }
    expect((await attempt("/sign-in/username", { username: victim.username, password: victim.password })).status).toBe(429);
    expect((await attempt("/sign-in/username", { username: other.username, password: other.password })).status).toBe(200);
  });

  it("keys the email form separately from the username form", async () => {
    // Actual behaviour: the throttle key is the submitted identifier, so the
    // username bucket and the email bucket of one account are independent.
    const user = await createUser();
    for (let i = 0; i < 10; i++) {
      await attempt("/sign-in/username", { username: user.username, password: `Wrong-Password-${i}xx` });
    }
    expect((await attempt("/sign-in/username", { username: user.username, password: user.password })).status).toBe(429);
    expect((await attempt("/sign-in/email", { email: user.email, password: user.password })).status).toBe(200);
  });

  it("does not count successful sign-ins toward the throttle", async () => {
    const user = await createUser();
    for (let i = 0; i < 12; i++) {
      expect((await attempt("/sign-in/username", { username: user.username, password: user.password })).status).toBe(200);
    }
    expect(await redis.exists(`ratelimit:signin:${user.username}`)).toBe(0);
  });

  it("refuses sign-in for a disabled account", async () => {
    const user = await createUser();
    await db.user.update({ where: { id: user.id }, data: { disabledAt: new Date(), disabledReason: "left" } });
    const res = await attempt("/sign-in/username", { username: user.username, password: user.password });
    expect(res.status).toBe(403);
    expect((await readJson<AuthError>(res)).message).toMatch(/disabled/);
    expect(sessionCookie()).toBeUndefined();
    expect(
      await db.auditLog.count({ where: { action: "auth.sign_in_failed", metadata: { path: ["identifier"], equals: user.username } } }),
    ).toBe(1);
  });

  it("blocks social sign-in entirely", async () => {
    const res = await attempt("/sign-in/social" as never, { provider: "google", callbackURL: "/files" });
    expect(res.status).toBe(403);
    expect((await readJson<AuthError>(res)).message).toBe("Sign in with your username and password.");
  });

  it("validates the request body", async () => {
    const res = await attempt("/sign-in/username", { username: "" } as never);
    expect(res.status).toBe(400);
  });
});
