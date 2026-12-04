import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { TEST_PASSWORD, readJson } from "../../../helpers";
import { authPostJson, sessionCookie, setClientIp } from "../../../helpers/platform-auth";

type AuthError = { code?: string; message?: string };

function body(overrides: Record<string, unknown> = {}) {
  const u = `signup_${Math.random().toString(36).slice(2, 8)}`;
  return { name: "Sign Up", email: `${u}@example.test`, username: u, password: TEST_PASSWORD, ...overrides };
}

describe("auth: sign-up through /api/auth/sign-up/email", () => {
  it("creates a VIEWER account, normalises the username and opens a session", async () => {
    setClientIp("198.51.100.21");
    const input = body({ username: "Mixed_Case.User" , email: "mixed@example.test" });
    const res = await authPostJson("/sign-up/email", input);
    expect(res.status).toBe(200);
    const data = await readJson<{ user: { id: string; role?: string } }>(res);
    expect(sessionCookie()).toBeTruthy();

    const row = await db.user.findUniqueOrThrow({ where: { id: data.user.id } });
    expect(row.username).toBe("mixed_case.user");
    expect(row.displayUsername).toBe("Mixed_Case.User");
    expect(row.role).toBe("VIEWER");
    expect(row.disabledAt).toBeNull();
    const account = await db.account.findFirstOrThrow({ where: { userId: row.id } });
    expect(account.providerId).toBe("credential");
    expect(account.password).not.toContain(TEST_PASSWORD);
  });

  it("ignores a role supplied by the client", async () => {
    const res = await authPostJson("/sign-up/email", body({ role: "SUPERADMIN" }));
    expect(res.status).toBe(200);
    const { user } = await readJson<{ user: { id: string } }>(res);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).role).toBe("VIEWER");
  });

  it("refuses a client-supplied disabledAt", async () => {
    const res = await authPostJson("/sign-up/email", body({ disabledAt: new Date().toISOString() }));
    expect(res.status).toBe(400);
    expect((await readJson<AuthError>(res)).code).toBe("FIELD_NOT_ALLOWED");
  });

  it("writes an auth.sign_up audit entry for the new account", async () => {
    setClientIp("198.51.100.22");
    const res = await authPostJson("/sign-up/email", body());
    const { user } = await readJson<{ user: { id: string } }>(res);
    const entry = await db.auditLog.findFirstOrThrow({ where: { action: "auth.sign_up", targetId: user.id } });
    expect(entry.actorId).toBe(user.id);
    expect(entry.targetType).toBe("user");
    expect(entry.ip).toBe("198.51.100.22");
  });

  it.each([
    ["too short", "ab", "USERNAME_TOO_SHORT"],
    ["too long", "a".repeat(31), "USERNAME_TOO_LONG"],
    ["invalid characters", "bad name!", "INVALID_USERNAME"],
  ])("rejects a username that is %s", async (_label, username, code) => {
    const res = await authPostJson("/sign-up/email", body({ username }), { absorb: false });
    expect(res.status).toBe(400);
    expect((await readJson<AuthError>(res)).code).toBe(code);
  });

  it("rejects a taken username (case-insensitively) and a taken email", async () => {
    const first = body();
    expect((await authPostJson("/sign-up/email", first, { absorb: false })).status).toBe(200);

    const sameUsername = await authPostJson(
      "/sign-up/email",
      body({ username: first.username.toUpperCase() }),
      { absorb: false },
    );
    expect(sameUsername.status).toBe(400);
    expect((await readJson<AuthError>(sameUsername)).code).toBe("USERNAME_IS_ALREADY_TAKEN");

    const sameEmail = await authPostJson("/sign-up/email", body({ email: first.email }), { absorb: false });
    expect(sameEmail.status).toBe(422);
    expect(await db.user.count({ where: { email: first.email } })).toBe(1);
  });

  it("enforces the 12–128 character password policy", async () => {
    const short = await authPostJson("/sign-up/email", body({ password: "short-pass1" }), { absorb: false });
    expect(short.status).toBe(400);
    expect((await readJson<AuthError>(short)).code).toBe("PASSWORD_TOO_SHORT");

    const long = await authPostJson("/sign-up/email", body({ password: "x".repeat(129) }), { absorb: false });
    expect(long.status).toBe(400);
    expect((await readJson<AuthError>(long)).code).toBe("PASSWORD_TOO_LONG");

    const exact = await authPostJson("/sign-up/email", body({ password: "x".repeat(12) }), { absorb: false });
    expect(exact.status).toBe(200);
  });

  it("rejects an invalid email address", async () => {
    const res = await authPostJson("/sign-up/email", body({ email: "not-an-email" }), { absorb: false });
    expect(res.status).toBe(400);
  });

  // Better-Auth skips its own origin check when NODE_ENV=test, so CSRF for
  // /api/auth is not asserted here (proxy.ts covers the other /api routes).
});
