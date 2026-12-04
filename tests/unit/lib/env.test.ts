import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The env contract is parsed once at module load, so every case swaps
 * `process.env` for a controlled object, resets the module registry and
 * re-imports `lib/env`. The original environment is restored after each test.
 */
type EnvModule = typeof import("@/lib/env");

const BASE: Record<string, string> = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/app_test",
  REDIS_URL: "redis://localhost:6379/0",
  MINIO_ENDPOINT: "localhost",
  MINIO_PORT: "9000",
  MINIO_ACCESS_KEY: "access",
  MINIO_SECRET_KEY: "secret",
  MINIO_BUCKET: "bucket-test",
  BETTER_AUTH_SECRET: "a".repeat(32),
  BETTER_AUTH_URL: "http://localhost:3000",
  APP_URL: "http://localhost:3000",
  CRON_SECRET: "c".repeat(16),
};

let original: NodeJS.ProcessEnv;

beforeEach(() => {
  original = process.env;
});

afterEach(() => {
  process.env = original;
  vi.resetModules();
});

/** Import lib/env under `BASE` merged with overrides (`undefined` deletes a key). */
async function loadEnv(overrides: Record<string, string | undefined> = {}): Promise<EnvModule> {
  const next: Record<string, string> = { ...BASE };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  process.env = next as NodeJS.ProcessEnv;
  vi.resetModules();
  return import("@/lib/env");
}

async function loadError(overrides: Record<string, string | undefined>): Promise<string> {
  try {
    await loadEnv(overrides);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected lib/env to throw");
}

describe("lib/env", () => {
  describe("valid configuration", () => {
    it("parses the minimal required set and applies defaults", async () => {
      const { env, emailEnabled, googleDriveEnabled, appOrigins } = await loadEnv({ NODE_ENV: undefined });
      expect(env).toMatchObject({
        NODE_ENV: "development",
        MINIO_PORT: 9000,
        MINIO_USE_SSL: false,
        FILE_VERSION_LIMIT: 20,
        DEFAULT_STORAGE_QUOTA_MB: 0,
        ALLOW_SIGNUP: true,
      });
      expect(env.MINIO_REGION).toBeUndefined();
      expect(env.MINIO_PATH_STYLE).toBeUndefined();
      expect(env.TRUSTED_ORIGINS).toBeUndefined();
      expect(env.GOOGLE_CLIENT_ID).toBeUndefined();
      expect(emailEnabled).toBe(false);
      expect(googleDriveEnabled).toBe(false);
      expect(appOrigins).toEqual(["http://localhost:3000"]);
    });

    it.each(["development", "test", "production"])("accepts NODE_ENV=%s", async (mode) => {
      expect((await loadEnv({ NODE_ENV: mode })).env.NODE_ENV).toBe(mode);
    });

    it("coerces numeric variables", async () => {
      const { env } = await loadEnv({ MINIO_PORT: "443", FILE_VERSION_LIMIT: "0", DEFAULT_STORAGE_QUOTA_MB: "2048" });
      expect(env.MINIO_PORT).toBe(443);
      expect(env.FILE_VERSION_LIMIT).toBe(0);
      expect(env.DEFAULT_STORAGE_QUOTA_MB).toBe(2048);
    });

    it.each([
      ["1", 1],
      ["65535", 65535],
    ])("accepts MINIO_PORT boundary %s", async (port, expected) => {
      expect((await loadEnv({ MINIO_PORT: port })).env.MINIO_PORT).toBe(expected);
    });

    it.each([["0"], ["1000"]])("accepts FILE_VERSION_LIMIT boundary %s", async (v) => {
      expect((await loadEnv({ FILE_VERSION_LIMIT: v })).env.FILE_VERSION_LIMIT).toBe(Number(v));
    });

    it("keeps optional cloud storage settings", async () => {
      const { env } = await loadEnv({ MINIO_REGION: "auto", MINIO_PATH_STYLE: "false", MINIO_USE_SSL: "true" });
      expect(env.MINIO_REGION).toBe("auto");
      expect(env.MINIO_PATH_STYLE).toBe(false);
      expect(env.MINIO_USE_SSL).toBe(true);
    });
  });

  describe("stringbool variables", () => {
    it.each([
      ["true", true],
      ["1", true],
      ["yes", true],
      ["on", true],
      ["y", true],
      ["enabled", true],
      ["TRUE", true],
      ["false", false],
      ["0", false],
      ["no", false],
      ["off", false],
      ["n", false],
      ["disabled", false],
      ["FALSE", false],
    ])("ALLOW_SIGNUP=%s → %s", async (raw, expected) => {
      expect((await loadEnv({ ALLOW_SIGNUP: raw })).env.ALLOW_SIGNUP).toBe(expected);
      expect((await loadEnv({ MINIO_USE_SSL: raw })).env.MINIO_USE_SSL).toBe(expected);
      expect((await loadEnv({ MINIO_PATH_STYLE: raw })).env.MINIO_PATH_STYLE).toBe(expected);
    });

    it.each([["maybe"], ["2"], ["truthy"], [""]])("rejects ALLOW_SIGNUP=%j", async (raw) => {
      expect(await loadError({ ALLOW_SIGNUP: raw })).toMatch(/- ALLOW_SIGNUP: /);
    });

    it("rejects an invalid MINIO_USE_SSL", async () => {
      expect(await loadError({ MINIO_USE_SSL: "sometimes" })).toMatch(/- MINIO_USE_SSL: /);
    });
  });

  describe("required and invalid variables", () => {
    it.each([
      "DATABASE_URL",
      "REDIS_URL",
      "MINIO_ENDPOINT",
      "MINIO_PORT",
      "MINIO_ACCESS_KEY",
      "MINIO_SECRET_KEY",
      "MINIO_BUCKET",
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "APP_URL",
      "CRON_SECRET",
    ])("fails fast when %s is missing", async (key) => {
      const message = await loadError({ [key]: undefined });
      expect(message).toContain("Invalid environment configuration. Fix the following variable(s):");
      expect(message).toMatch(new RegExp(`\\n  - ${key}: `));
      expect(message).toContain("See .env.example for the full contract.");
    });

    it.each([
      ["DATABASE_URL", "not a url", "must be a valid postgres connection URL"],
      ["REDIS_URL", "not a url", "must be a valid redis connection URL"],
      ["BETTER_AUTH_URL", "nope", "must be a valid URL"],
      ["APP_URL", "example.com", "must be a valid URL"],
      ["MINIO_ENDPOINT", "", "is required"],
      ["MINIO_ACCESS_KEY", "", "is required"],
      ["MINIO_SECRET_KEY", "", "is required"],
      ["MINIO_BUCKET", "", "is required"],
      ["MINIO_PORT", "0", "must be a valid port"],
      ["MINIO_PORT", "65536", "must be a valid port"],
      ["MINIO_PORT", "80.5", "must be an integer"],
      ["BETTER_AUTH_SECRET", "a".repeat(31), "must be at least 32 characters"],
      ["CRON_SECRET", "c".repeat(15), "must be at least 16 characters"],
      ["NODE_ENV", "staging", ""],
      ["FILE_VERSION_LIMIT", "-1", ""],
      ["FILE_VERSION_LIMIT", "1001", ""],
      ["FILE_VERSION_LIMIT", "2.5", ""],
      ["DEFAULT_STORAGE_QUOTA_MB", "-1", ""],
      ["MINIO_REGION", "", ""],
    ])("rejects %s=%j", async (key, value, detail) => {
      const message = await loadError({ [key]: value });
      expect(message).toContain(`  - ${key}: ${detail}`);
    });

    it("rejects a non-numeric MINIO_PORT", async () => {
      expect(await loadError({ MINIO_PORT: "http" })).toMatch(/- MINIO_PORT: /);
    });

    it("lists every problem at once, one per line", async () => {
      const message = await loadError({ DATABASE_URL: undefined, APP_URL: "x", CRON_SECRET: "short" });
      const lines = message.split("\n").filter((l) => l.startsWith("  - "));
      expect(lines.map((l) => l.split(":")[0].trim())).toEqual(
        expect.arrayContaining(["- DATABASE_URL", "- APP_URL", "- CRON_SECRET"]),
      );
      expect(lines).toHaveLength(3);
    });

    it("never echoes secret values in the error", async () => {
      const message = await loadError({ BETTER_AUTH_SECRET: "tooshort-but-secret" });
      expect(message).not.toContain("tooshort-but-secret");
    });
  });

  describe("TRUSTED_ORIGINS", () => {
    it.each([
      ["", ["http://localhost:3000"]],
      ["https://cloud.example.com", ["http://localhost:3000", "https://cloud.example.com"]],
      [
        " https://a.example.com/ , http://10.0.0.5:3070/path?q=1 ,",
        ["http://localhost:3000", "https://a.example.com", "http://10.0.0.5:3070"],
      ],
      ["http://localhost:3000,http://localhost:3000/", ["http://localhost:3000"]], // de-duplicated against APP_URL
      ["HTTPS://UPPER.example.com:443", ["http://localhost:3000", "https://upper.example.com"]],
      [",,", ["http://localhost:3000"]],
    ])("TRUSTED_ORIGINS=%j → appOrigins %j", async (raw, expected) => {
      expect((await loadEnv({ TRUSTED_ORIGINS: raw })).appOrigins).toEqual(expected);
    });

    it("normalizes APP_URL to its origin and keeps it first", async () => {
      const { appOrigins } = await loadEnv({
        APP_URL: "http://192.168.8.9:3070/some/path/",
        TRUSTED_ORIGINS: "https://tunnel.example.com",
      });
      expect(appOrigins).toEqual(["http://192.168.8.9:3070", "https://tunnel.example.com"]);
    });

    it.each([["not-a-url"], ["https://ok.example.com,not a url"], ["example.com"]])(
      "rejects %j",
      async (raw) => {
        expect(await loadError({ TRUSTED_ORIGINS: raw })).toContain(
          "  - TRUSTED_ORIGINS: must be a comma-separated list of URLs",
        );
      },
    );
  });

  describe("Google Drive pairing", () => {
    it("enables the integration when both id and secret are set", async () => {
      const { env, googleDriveEnabled } = await loadEnv({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" });
      expect(googleDriveEnabled).toBe(true);
      expect(env.GOOGLE_CLIENT_ID).toBe("id");
    });

    it("treats empty values as unset", async () => {
      const { env, googleDriveEnabled } = await loadEnv({ GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" });
      expect(googleDriveEnabled).toBe(false);
      expect(env.GOOGLE_CLIENT_ID).toBeUndefined();
      expect(env.GOOGLE_CLIENT_SECRET).toBeUndefined();
    });

    it.each([
      [{ GOOGLE_CLIENT_ID: "id" }],
      [{ GOOGLE_CLIENT_SECRET: "secret" }],
      [{ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "" }],
      [{ GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "secret" }],
    ])("rejects a half-configured pair %j", async (overrides) => {
      expect(await loadError(overrides)).toContain(
        "  - GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together",
      );
    });
  });

  describe("email configuration", () => {
    it.each([
      [{ EMAIL_FROM: "noreply@example.com", RESEND_API_KEY: "re_key" }, true],
      [{ EMAIL_FROM: "noreply@example.com", SMTP_URL: "smtp://mail.example.com:25" }, true],
      [{ EMAIL_FROM: "noreply@example.com", SMTP_URL: "smtps://u:p@mail.example.com:465" }, true],
      [{ EMAIL_FROM: "noreply@example.com" }, false],
      [{ RESEND_API_KEY: "re_key" }, false],
      [{ SMTP_URL: "smtp://mail.example.com" }, false],
      [{ EMAIL_FROM: "", RESEND_API_KEY: "", SMTP_URL: "" }, false],
    ])("emailEnabled for %j → %s", async (overrides, expected) => {
      expect((await loadEnv(overrides)).emailEnabled).toBe(expected);
    });

    it.each([["http://mail.example.com"], ["mail.example.com"], ["smtp:mail.example.com"]])(
      "rejects SMTP_URL=%j",
      async (raw) => {
        expect(await loadError({ SMTP_URL: raw })).toContain("  - SMTP_URL: must be an smtp:// or smtps:// URL");
      },
    );

    // URL.canParse accepts host-less non-special schemes, so a bare "smtp://"
    // passes validation and only fails when nodemailer connects.
    it("accepts a host-less smtp:// URL (validation is syntactic only)", async () => {
      expect((await loadEnv({ SMTP_URL: "smtp://" })).env.SMTP_URL).toBe("smtp://");
    });

    it("rejects an EMAIL_FROM shorter than 3 characters", async () => {
      expect(await loadError({ EMAIL_FROM: "ab" })).toMatch(/- EMAIL_FROM: /);
    });
  });
});
