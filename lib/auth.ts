import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { twoFactor, username } from "better-auth/plugins";
import { db } from "./db";
import { env, appOrigins, googleDriveEnabled } from "./env";
import { DRIVE_SCOPE } from "./google-drive-scope";
import { redis, redisKey, NS } from "./redis";

export const auth = betterAuth({
  database: prismaAdapter(db, {
    provider: "postgresql",
  }),
  emailAndPassword: {
    enabled: true,
    // Admins can turn off self-registration (accounts then come from the
    // Users console, plan/phase-22).
    disableSignUp: !env.ALLOW_SIGNUP,
    minPasswordLength: 8,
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
    }),
  },
  plugins: [
    username(),
    // TOTP two-factor authentication with backup codes (plan/phase-19).
    twoFactor({ issuer: "Anticloud" }),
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
      "/sign-up/email": {
        window: 60,
        max: 5,
      }
    }
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60 * 24, // 1 day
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
    // One cookie name for both plain-HTTP (intranet) and HTTPS (tunnel)
    // origins: `__Secure-` cookies are rejected by browsers over HTTP.
    // ponytail: no Secure flag on the tunnel; per-origin cookie config if a
    // deployment ever goes HTTPS-only.
    useSecureCookies: false,
  },
});
