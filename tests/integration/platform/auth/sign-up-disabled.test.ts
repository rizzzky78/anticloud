import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { TEST_PASSWORD, callRoute, readJson } from "../../../helpers";

/**
 * ALLOW_SIGNUP=false: `lib/env.ts` parses the environment once at load, so the
 * auth modules are re-imported after flipping the variable.
 */
describe("auth: self-registration disabled (ALLOW_SIGNUP=false)", () => {
  const previous = process.env.ALLOW_SIGNUP;
  let POST: (req: never, ctx: never) => Promise<Response>;
  let auth: typeof import("@/lib/auth").auth;

  beforeAll(async () => {
    process.env.ALLOW_SIGNUP = "false";
    vi.resetModules();
    ({ POST } = (await import("@/app/api/auth/[...all]/route")) as never);
    ({ auth } = await import("@/lib/auth"));
  });

  afterAll(() => {
    process.env.ALLOW_SIGNUP = previous;
    vi.resetModules();
  });

  it("refuses sign-up through the route handler and creates no user", async () => {
    const res = await callRoute(POST as never, {
      method: "POST",
      path: "/api/auth/sign-up/email",
      json: { name: "Nope", email: "nope@example.test", username: "nope_user", password: TEST_PASSWORD },
    });
    expect(res.status).toBe(400);
    expect((await readJson<{ code: string }>(res)).code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
    expect(await db.user.count({ where: { email: "nope@example.test" } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "auth.sign_up" } })).toBe(0);
  });

  it("still lets existing accounts sign in", async () => {
    // Accounts then come from the admin console; create one the same way.
    const { hashPassword } = await import("@/lib/auth-admin");
    const user = await db.user.create({
      data: { name: "Existing", email: "existing@example.test", username: "existing", emailVerified: true },
    });
    await db.account.create({
      data: { userId: user.id, accountId: user.id, providerId: "credential", password: await hashPassword(TEST_PASSWORD) },
    });
    const res = await auth.api.signInUsername({
      body: { username: "existing", password: TEST_PASSWORD },
      headers: new Headers({ "x-client-ip": "198.51.100.40" }),
      asResponse: true,
    });
    expect(res.status).toBe(200);
  });
});
