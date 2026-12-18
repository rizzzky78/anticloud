import { z } from "zod";

/**
 * Environment contract.
 *
 * This is the ONLY module in the codebase that reads `process.env`. Everything
 * else imports the typed `env` object below. The schema is parsed once at module
 * load: a missing or invalid variable throws immediately with a readable list of
 * problems, so the process fails fast instead of crashing deep in a request.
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

  // Object storage (S3-compatible) — consumed only by `lib/storage.ts`.
  // The `minio` SDK speaks plain S3, so the SAME variables point at either a
  // local MinIO server OR a cloud provider (Cloudflare R2, AWS S3, Backblaze
  // B2, …). Only the endpoint/port/SSL change; for cloud you additionally set
  // MINIO_REGION (and usually MINIO_USE_SSL=true, MINIO_PORT=443).
  MINIO_ENDPOINT: z.string().min(1, "is required"),
  MINIO_PORT: z.coerce
    .number()
    .int("must be an integer")
    .min(1, "must be a valid port")
    .max(65535, "must be a valid port"),
  MINIO_ACCESS_KEY: z.string().min(1, "is required"),
  MINIO_SECRET_KEY: z.string().min(1, "is required"),
  MINIO_BUCKET: z.string().min(1, "is required"),
  MINIO_USE_SSL: z.stringbool().default(false),
  // Optional — only needed for cloud storage. Examples: "auto" (R2),
  // "us-east-1" (AWS). Leave unset for a local MinIO server.
  MINIO_REGION: z.string().min(1).optional(),
  // Optional — addressing style. Local MinIO & R2 use path-style (default true
  // for non-AWS endpoints in the SDK); AWS S3 uses virtual-hosted style. Only
  // set this to override the SDK's auto-detection.
  MINIO_PATH_STYLE: z.stringbool().optional(),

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

  // Internal auth bridge (RUST_MIGRATION.md R2): bearer secret the Rust API
  // sends to /api/internal/auth/*. Optional until the R13 cutover so the
  // current deployment boots without it; unset (or empty) disables the bridge.
  // ponytail: becomes required at R13, when the Rust API depends on it.
  INTERNAL_API_SECRET: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().min(32, "must be at least 32 characters").optional(),
  ),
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

  // Previous versions kept per file when content is replaced. Oldest beyond
  // this limit are pruned (binary + row). 0 disables version history.
  FILE_VERSION_LIMIT: z.coerce.number().int().min(0).max(1000).default(20),

  // Default per-user storage quota in MiB when a user has no explicit quota.
  // 0 (default) = unlimited.
  DEFAULT_STORAGE_QUOTA_MB: z.coerce.number().int().min(0).default(0),

  // Public self-registration. Set false to let only admins create accounts.
  ALLOW_SIGNUP: z.stringbool().default(true),

  // Google Drive integration (optional, plan/phase-24). Set BOTH to an OAuth
  // client from Google Cloud Console (Web application, Drive API enabled) to
  // let users link their Google account and mirror files to their Drive.
  // Authorized redirect URI: <each app origin>/api/auth/callback/google
  // Empty values (`GOOGLE_CLIENT_ID=` in an env file) count as unset.
  GOOGLE_CLIENT_ID: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),

  // Outgoing email (optional): share-by-email magic links and their one-time
  // codes. EMAIL_FROM plus ONE transport: RESEND_API_KEY (Resend HTTP API) or
  // SMTP_URL (e.g. smtps://user:pass@smtp.example.com:465). Resend wins when
  // both are set. Empty values count as unset.
  EMAIL_FROM: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(3).optional()),
  RESEND_API_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
  SMTP_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .refine((v) => /^smtps?:\/\//.test(v) && URL.canParse(v), { message: "must be an smtp:// or smtps:// URL" })
      .optional(),
  ),

  // Antivirus scanning (optional, plan/phase-25). Set CLAMAV_HOST to the clamd
  // host (e.g. `clamav` in docker-compose) to scan every stored binary in the
  // background. Empty or unset disables scanning.
  CLAMAV_HOST: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(1).optional()),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  // Idle socket timeout (no bytes either way) while content streams to clamd.
  CLAMAV_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(60_000),
  // How long to wait for clamd's verdict after the last byte: clamd sends
  // nothing while it scans. Stays under the 30 min stale-job window (lib/jobs).
  CLAMAV_SCAN_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(1_500_000).default(600_000),
  // Scans the worker runs at once. Keep at or below clamd's MaxThreads
  // (docker/clamav/clamd.conf), leaving a thread for PING/VERSION.
  CLAMAV_SCAN_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(3),
  // Larger content is marked SKIPPED (not scanned). Keep at or below clamd's
  // StreamMaxLength / MaxFileSize / MaxScanSize (docker/clamav/clamd.conf);
  // anything clamd refuses as too large is marked SKIPPED as well.
  CLAMAV_MAX_SCAN_MB: z.coerce.number().int().min(1).max(2048).default(512),
  // true: content awaiting a verdict is served only to its uploader.
  // false: only INFECTED content is blocked.
  CLAMAV_STRICT: z.stringbool().default(true),

  // Office document previews (optional, plan/phase-26). URL of a Gotenberg 8
  // (LibreOffice) service, e.g. http://gotenberg:3000. Empty or unset disables
  // Word/Excel/PowerPoint/ODF thumbnails; other preview kinds still render.
  GOTENBERG_URL: z.preprocess((v) => (v === "" ? undefined : v), z.url().optional()),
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

/** True when outgoing email is configured (share-by-email). */
export const emailEnabled = !!(env.EMAIL_FROM && (env.RESEND_API_KEY || env.SMTP_URL));

/** True when the maintainer configured the optional Google Drive integration. */
export const googleDriveEnabled = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

/** True when a clamd host is configured (plan/phase-25). */
export const clamavEnabled = !!env.CLAMAV_HOST;

/** True when a Gotenberg service is configured for office previews (plan/phase-26). */
export const officePreviewsEnabled = !!env.GOTENBERG_URL;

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
