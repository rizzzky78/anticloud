import { z } from "zod";

/**
 * Environment contract.
 *
 * This is the ONLY module in the codebase that reads `process.env`. Everything
 * else imports the typed `env` object below. The schema is parsed once at module
 * load: a missing or invalid variable throws immediately with a readable list of
 * problems, so the process fails fast instead of crashing deep in a request.
 *
 * Only the web side's variables are here. Storage, antivirus, email, office preview and quota
 * settings share the same `.env` but are read by the Rust API and worker.
 *
 * @see ../.env.example for documentation of every variable.
 */
const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  // PostgreSQL — consumed by the Prisma driver adapter in `lib/db.ts`.
  DATABASE_URL: z.url({ message: "must be a valid postgres connection URL" }),

  // Redis / Dragonfly — consumed by `lib/redis.ts`.
  REDIS_URL: z.url({ message: "must be a valid redis connection URL" }),

  // Better-Auth.
  BETTER_AUTH_SECRET: z
    .string()
    .min(32, "must be at least 32 characters"),
  BETTER_AUTH_URL: z.url({ message: "must be a valid URL" }),

  // Application.
  APP_URL: z.url({ message: "must be a valid URL" }),
  // Extra origins allowed to make auth requests, comma-separated. Needed when
  // the app is reachable at more than one address (e.g. two intranet IPs).
  // APP_URL is always trusted; list the OTHER origins here. Optional.
  // Example: APP_URL=http://192.168.8.9:3070 and
  // TRUSTED_ORIGINS=https://cloud.oilmovement70.com (a Cloudflare tunnel).
  TRUSTED_ORIGINS: z
    .string()
    .optional()
    .refine(
      (v) => !v || v.split(",").map((o) => o.trim()).filter(Boolean).every((o) => URL.canParse(o)),
      { message: "must be a comma-separated list of URLs" },
    ),
  CRON_SECRET: z.string().min(16, "must be at least 16 characters"),

  // Shared secret between Next.js and the Rust API (RUST_MIGRATION.md R2, R12):
  // the bearer Rust sends to /api/internal/auth/* and the X-Internal-Secret
  // lib/api/client.ts sends to Rust. Required since the R13 topology.
  INTERNAL_API_SECRET: z.string().min(32, "must be at least 32 characters"),
  // Base URL the Rust API uses to reach this Next.js server on the private
  // network. Read by the Rust config; validated here so one .env drives both.
  WEB_INTERNAL_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.url({ message: "must be a valid URL" }).default("http://anticloud-production:3000"),
  ),
  // Base URL this server uses to reach the Rust API on the private network,
  // bypassing the Caddy gateway (`lib/api/client.ts`, RUST_MIGRATION.md R12).
  RUST_API_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.url({ message: "must be a valid URL" }).default("http://anticloud-api:8080"),
  ),

  // Public self-registration. Set false to let only admins create accounts.
  ALLOW_SIGNUP: z.stringbool().default(true),

  // Google Drive integration (optional, plan/phase-24). Set BOTH to an OAuth
  // client from Google Cloud Console (Web application, Drive API enabled) to
  // let users link their Google account and mirror files to their Drive.
  // Authorized redirect URI: <each app origin>/api/auth/callback/google
  // Empty values (`GOOGLE_CLIENT_ID=` in an env file) count as unset.
  GOOGLE_CLIENT_ID: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
}).refine((e) => !!e.GOOGLE_CLIENT_ID === !!e.GOOGLE_CLIENT_SECRET, {
  message: "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together",
  path: ["GOOGLE_CLIENT_ID"],
});

/** Inferred, fully-typed shape of the validated environment. */
export type Env = z.infer<typeof envSchema>;

function parseEnv(): Env {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");

    throw new Error(
      `Invalid environment configuration. Fix the following variable(s):\n${issues}\n` +
        `See .env.example for the full contract.`,
    );
  }

  return result.data;
}

/** Validated, typed environment. Import this — never read `process.env` elsewhere. */
export const env: Env = parseEnv();

/** True when the maintainer configured the optional Google Drive integration. */
export const googleDriveEnabled = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

/**
 * Every origin the app answers on: APP_URL first, then TRUSTED_ORIGINS.
 * Normalised to `scheme://host[:port]` with no trailing slash.
 */
export const appOrigins: string[] = [
  ...new Set(
    [env.APP_URL, ...(env.TRUSTED_ORIGINS?.split(",") ?? [])]
      .map((o) => o.trim())
      .filter(Boolean)
      .map((o) => new URL(o).origin),
  ),
];
