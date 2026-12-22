/**
 * Writes `backend/fixtures/session.json`: a real Better-Auth session as it
 * lands in secondary storage (`session:<token>`), plus the signed cookie for
 * it, so `anticloud_core::session` is tested against Better-Auth's own output
 * (RUST_MIGRATION.md R2.1).
 *
 * The auth instance mirrors the session-relevant parts of `lib/auth.ts`
 * (username + twoFactor plugins, the `role` / `disabledAt` additional fields,
 * secondary storage) on an in-memory database, so nothing external is needed.
 *
 * Run from the repository root: `bun tests/helpers/generate-session-fixture.ts`.
 * Re-run (and commit the JSON) on every Better-Auth bump.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { twoFactor, username } from "better-auth/plugins";

/** Same non-secret fixture key as the other committed Rust fixtures (fixtures/). */
const SECRET = "anticloud-rust-fixture-secret-0123456789abcdef";

async function main(): Promise<void> {
  const storage = new Map<string, string>();
  const auth = betterAuth({
    database: memoryAdapter({ user: [], session: [], account: [], verification: [], twoFactor: [] }),
    secret: SECRET,
    baseURL: "http://localhost:3000",
    emailAndPassword: { enabled: true },
    plugins: [username(), twoFactor({ issuer: "Anticloud" })],
    secondaryStorage: {
      get: async (key) => storage.get(key) ?? null,
      set: async (key, value) => {
        storage.set(key, value);
      },
      delete: async (key) => {
        storage.delete(key);
      },
    },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    user: {
      additionalFields: {
        disabledAt: { type: "date", required: false, input: false },
        role: { type: "string", required: false, defaultValue: "VIEWER", input: false },
      },
    },
  });

  const { headers } = await auth.api.signUpEmail({
    body: {
      email: "jane.doe@example.com",
      password: "fixture-password-123",
      name: "Jane Doe",
      username: "jane",
    },
    returnHeaders: true,
  });

  const setCookie = headers.get("set-cookie") ?? "";
  const match = /better-auth\.session_token=([^;]+)/.exec(setCookie);
  if (!match) throw new Error(`no session cookie in: ${setCookie}`);
  const cookieValue = match[1];
  const token = decodeURIComponent(cookieValue).split(".")[0];
  const record = storage.get(token);
  if (!record) throw new Error("session record missing from secondary storage");

  const session = await auth.api.getSession({
    headers: new Headers({ cookie: `better-auth.session_token=${cookieValue}` }),
    query: { disableCookieCache: true },
  });
  if (session?.session.token !== token) throw new Error("Better-Auth did not accept its own cookie");

  const fixture = {
    generatedBy: "tests/helpers/generate-session-fixture.ts",
    secret: SECRET,
    cookieValue,
    token,
    record,
  };
  const out = resolve(import.meta.dirname, "../../backend/fixtures/session.json");
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`wrote ${out}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
