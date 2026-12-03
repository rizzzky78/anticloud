import { randomUUID } from "node:crypto";
import type { Role } from "@prisma/client";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { absorbSetCookie, requestHeaders, resetRequest, setCookies } from "./request-context";

export const TEST_PASSWORD = "Correct-Horse-Battery-9";

export interface TestUser {
  id: string;
  email: string;
  username: string;
  name: string;
  role: Role;
  password: string;
  /** Cookies of a live session for this user (better-auth session token). */
  cookies: Record<string, string>;
}

function parseCookies(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of headers.getSetCookie()) {
    const pair = line.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Registers a real account through Better-Auth, applies the role, then signs
 * in so the returned session reflects that role.
 */
export async function createUser(
  opts: { role?: Role; username?: string; email?: string; name?: string; password?: string } = {},
): Promise<TestUser> {
  const suffix = randomUUID().slice(0, 8);
  const username = (opts.username ?? `user_${suffix}`).toLowerCase();
  const email = opts.email ?? `${username}@example.test`;
  const name = opts.name ?? `Test ${username}`;
  const password = opts.password ?? TEST_PASSWORD;
  const role: Role = opts.role ?? "VIEWER";

  const signUp = await auth.api.signUpEmail({
    body: { email, password, name, username },
    headers: requestHeaders(),
  });
  const id = signUp.user.id;
  if (role !== "VIEWER") await db.user.update({ where: { id }, data: { role } });
  // Drop the sign-up session so only the role-correct one below exists.
  await db.session.deleteMany({ where: { userId: id } });

  const cookies = await signInCookies(username, password);
  return { id, email, username, name, role, password, cookies };
}

/** Sign in by username and return the session cookies. */
export async function signInCookies(username: string, password = TEST_PASSWORD): Promise<Record<string, string>> {
  const res = await auth.api.signInUsername({
    body: { username, password },
    headers: requestHeaders(),
    asResponse: true,
  });
  if (!res.ok) throw new Error(`signInUsername failed for ${username}: ${res.status} ${await res.text()}`);
  return parseCookies(res.headers);
}

/** Make every following action / route call run as `user`. */
export function actAs(user: TestUser): void {
  resetRequest();
  setCookies(user.cookies);
}

/** Make every following call anonymous. */
export function actAsAnonymous(): void {
  resetRequest();
}

/** Re-run a Better-Auth endpoint as a raw Response and absorb its cookies. */
export async function authResponse(res: Response): Promise<Response> {
  absorbSetCookie(res.headers);
  return res;
}
