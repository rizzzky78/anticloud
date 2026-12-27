import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { createHash } from "node:crypto";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { twoFactor, username } from "better-auth/plugins";
import { db } from "./db";
import { env, appOrigins, googleDriveEnabled } from "./env";
import { DRIVE_SCOPE } from "./google-drive-scope";
import { redis, redisKey, NS } from "./redis";
import { CLIENT_IP_HEADER, clientIpFrom } from "./client-ip";
import { isThrottled, recordFailure } from "./rate-limit";
import { recordAudit } from "./audit";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./password-policy";

type AuthHookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

const SIGN_IN_PATHS = new Set(["/sign-in/username", "/sign-in/email"]);
const TWO_FACTOR_VERIFY_PATHS = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/two-factor/verify-otp",
]);

/** Successful account changes worth an audit entry. */
const AUDITED_PATHS: Record<string, string> = {
  "/sign-up/email": "auth.sign_up",
  "/change-password": "auth.password_change",
  "/two-factor/disable": "auth.2fa_disable",
  "/revoke-sessions": "auth.revoke_sessions",
  "/revoke-other-sessions": "auth.revoke_sessions",
};

/**
 * Failed-attempt throttle keyed by the account being attacked (not the
 * client address, which Better-Auth's own per-IP limiter already covers):
 *   sign-in → the username/email, 10 failures per 15 minutes;
 *   2FA     → the pending two-factor cookie, 5 failures per 5 minutes.
 */
function credentialThrottle(ctx: AuthHookContext) {
  if (SIGN_IN_PATHS.has(ctx.path)) {
    const body = (ctx.body ?? {}) as { username?: unknown; email?: unknown };
    const id = body.username ?? body.email;
    if (typeof id !== "string" || !id.trim()) return null;
    return { key: `signin:${id.trim().toLowerCase().slice(0, 254)}`, max: 10, window: 15 * 60 };
  }
  if (TWO_FACTOR_VERIFY_PATHS.has(ctx.path)) {
    const pending = ctx.getCookie(ctx.context.createAuthCookie("two_factor").name);
    const subject = pending
      ? createHash("sha256").update(pending).digest("base64url")
      : clientIpFrom(ctx.headers ?? new Headers());
    return { key: `2fa:${subject}`, max: 5, window: 5 * 60 };
  }
  return null;
}

/** `enrolling`: a signed-in person without 2FA enters their first code, which is what turns it on. */
function auditAction(
  path: string,
  failed: boolean,
  signedIn: boolean,
  enrolling: boolean,
): string | null {
  if (SIGN_IN_PATHS.has(path)) {
    return failed ? "auth.sign_in_failed" : signedIn ? "auth.sign_in" : "auth.sign_in_2fa_pending";
  }
  if (TWO_FACTOR_VERIFY_PATHS.has(path)) {
    return failed ? "auth.2fa_failed" : enrolling ? "auth.2fa_enable" : "auth.2fa_verified";
  }
  return failed ? null : (AUDITED_PATHS[path] ?? null);
}

/** The account behind a sign-in attempt, by the submitted username or email. */
async function signInSubjectId(body: { username?: unknown; email?: unknown }): Promise<string | null> {
  const where =
    typeof body.username === "string"
      ? { username: body.username.trim().toLowerCase() }
      : typeof body.email === "string"
        ? { email: body.email.trim().toLowerCase() }
        : null;
  if (!where) return null;
  const user = await db.user.findUnique({ where, select: { id: true } });
  return user?.id ?? null;
}

/**
 * Failure counting and audit entries. A plugin rather than `hooks.after`:
 * Better-Auth runs `hooks.after` BEFORE plugin hooks, and the twoFactor
 * plugin's after hook is what turns a password sign-in into a pending 2FA
 * challenge (clearing `newSession`). Registered after twoFactor, this sees
 * the final outcome.
 */
const auditPlugin = {
  id: "anticloud-audit",
  hooks: {
    after: [
      {
        matcher: () => true,
        handler: createAuthMiddleware(async (ctx) => {
          const failed = isAPIError(ctx.context.returned);
          const throttle = credentialThrottle(ctx);
          if (throttle && failed) await recordFailure(throttle.key, throttle.window);

          const newSession = ctx.context.newSession;
          const sessionUser = ctx.context.session?.user as { twoFactorEnabled?: boolean | null } | undefined;
          const enrolling = !!sessionUser && !sessionUser.twoFactorEnabled;
          const action = auditAction(ctx.path, failed, !!newSession, enrolling);
          if (!action) return;
          const body = (ctx.body ?? {}) as { username?: unknown; email?: unknown };
          const actorId =
            newSession?.user.id ??
            ctx.context.session?.user.id ??
            (action === "auth.sign_in_2fa_pending" ? await signInSubjectId(body).catch(() => null) : null);
          await recordAudit({
            actorId,
            action,
            targetType: "user",
            targetId: actorId,
            ip: clientIpFrom(ctx.headers ?? new Headers()),
            metadata:
              failed && SIGN_IN_PATHS.has(ctx.path)
                ? { identifier: String(body.username ?? body.email ?? "").slice(0, 254) }
                : {},
          }).catch((err) => console.error("[auth] Failed to record audit entry:", err));
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

export const auth = betterAuth({
  database: prismaAdapter(db, {
    provider: "postgresql",
  }),
  emailAndPassword: {
    enabled: true,
    // Admins can turn off self-registration (accounts then come from the
    // Users console, plan/phase-22).
    disableSignUp: !env.ALLOW_SIGNUP,
    minPasswordLength: PASSWORD_MIN_LENGTH,
    maxPasswordLength: PASSWORD_MAX_LENGTH,
    revokeSessionsOnPasswordReset: true,
  },
  appName: "Anticloud",
  // Optional Google Drive integration (plan/phase-24). Google is a LINKED
  // account only: it carries the Drive token, never signs anyone in or up.
  ...(googleDriveEnabled
    ? {
        socialProviders: {
          google: {
            clientId: env.GOOGLE_CLIENT_ID!,
            clientSecret: env.GOOGLE_CLIENT_SECRET!,
            // `drive.file`: access only to files this app creates.
            scope: [DRIVE_SCOPE],
            // Refresh token so the worker can sync while the user is away.
            accessType: "offline",
            prompt: "consent",
            disableSignUp: true,
            disableImplicitSignUp: true,
          },
        },
      }
    : {}),
  account: {
    // OAuth tokens are encrypted at rest with BETTER_AUTH_SECRET.
    encryptOAuthTokens: true,
    accountLinking: {
      enabled: true,
      // Local accounts use usernames; the Google address rarely matches.
      allowDifferentEmails: true,
      updateUserInfoOnLink: false,
    },
  },
  hooks: {
    // Social sign-in would bypass two-factor and the admin-managed account
    // lifecycle; Google is reachable only through `linkSocial`.
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/sign-in/social") {
        throw new APIError("FORBIDDEN", {
          message: "Sign in with your username and password.",
        });
      }
      const throttle = credentialThrottle(ctx);
      if (throttle && (await isThrottled(throttle.key, throttle.max, throttle.window))) {
        throw new APIError("TOO_MANY_REQUESTS", {
          message: "Too many failed attempts. Try again in a few minutes.",
        });
      }
    }),
  },
  plugins: [
    username(),
    // TOTP two-factor authentication with backup codes (plan/phase-19).
    twoFactor({ issuer: "Anticloud" }),
    // Must stay after twoFactor: see `auditPlugin`.
    auditPlugin,
  ],
  secondaryStorage: {
    get: async (key) => {
      const val = await redis.get(redisKey(NS.session, key));
      return val ? val : null;
    },
    set: async (key, value, ttl) => {
      const k = redisKey(NS.session, key);
      if (ttl) {
        await redis.set(k, value, "EX", ttl);
      } else {
        await redis.set(k, value);
      }
    },
    delete: async (key) => {
      await redis.del(redisKey(NS.session, key));
    }
  },
  rateLimit: {
    storage: "secondary-storage",
    customRules: {
      "/sign-in/email": {
        window: 60,
        max: 5,
      },
      "/sign-in/username": {
        window: 60,
        max: 5,
      },
      "/sign-up/email": {
        window: 60,
        max: 5,
      }
    }
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60 * 24, // 1 day
    /**
     * Listing one's own sessions must work for the whole life of a session, not only in the
     * first day after signing in. Password changes still ask for the current password.
     */
    freshAge: 0,
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60, // 5 minutes
    }
  },
  databaseHooks: {
    session: {
      create: {
        // Disabled accounts cannot open new sessions (plan/phase-22).
        before: async (session) => {
          const user = await db.user.findUnique({
            where: { id: session.userId },
            select: { disabledAt: true },
          });
          if (user?.disabledAt) {
            throw new APIError("FORBIDDEN", {
              message: "This account has been disabled. Contact an administrator.",
            });
          }
        },
      },
    },
  },
  user: {
    additionalFields: {
      disabledAt: {
        type: "date",
        required: false,
        input: false,
      },
      role: {
        type: "string",
        required: false,
        defaultValue: "VIEWER",
        // Never accept `role` from the client (sign-up / update-user bodies).
        // Roles change only through the admin-only `setSystemRole` action.
        input: false,
      }
    }
  },
  secret: env.BETTER_AUTH_SECRET,
  // Multi-host: the app answers on APP_URL and every TRUSTED_ORIGINS entry
  // (e.g. an intranet IP over HTTP and a Cloudflare tunnel over HTTPS). The
  // base URL is derived per request from the Host header, validated against
  // this allowlist; unknown hosts fall back to BETTER_AUTH_URL.
  baseURL: {
    allowedHosts: appOrigins.map((o) => new URL(o).host),
    fallback: env.BETTER_AUTH_URL,
    protocol: "auto",
  },
  trustedOrigins: appOrigins,
  advanced: {
    // The tunnel terminates TLS and forwards x-forwarded-host/-proto.
    trustedProxyHeaders: true,
    // Per-IP limits use the trusted address resolved in proxy.ts, not the
    // spoofable left-most X-Forwarded-For entry.
    ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    // Secure (`__Secure-`) cookies whenever every origin is HTTPS. A mixed
    // deployment (plain-HTTP intranet + HTTPS tunnel) needs one cookie name
    // both can read, and browsers reject Secure cookies over HTTP.
    useSecureCookies: appOrigins.every((o) => o.startsWith("https://")),
  },
});
