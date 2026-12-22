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
  BETTER_AUTH_SECRET: "a".repeat(32),
  BETTER_AUTH_URL: "http://localhost:3000",
  APP_URL: "http://localhost:3000",
  CRON_SECRET: "c".repeat(16),
  INTERNAL_API_SECRET: "i".repeat(32),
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
      const { env, googleDriveEnabled, appOrigins } = await loadEnv({ NODE_ENV: undefined });
      expect(env).toMatchObject({
        NODE_ENV: "development",
        ALLOW_SIGNUP: true,
        WEB_INTERNAL_URL: "http://anticloud-production:3000",
        RUST_API_URL: "http://anticloud-api:8080",
      });
      expect(env.TRUSTED_ORIGINS).toBeUndefined();
      expect(env.GOOGLE_CLIENT_ID).toBeUndefined();
      expect(googleDriveEnabled).toBe(false);
      expect(appOrigins).toEqual(["http://localhost:3000"]);
    });

    it.each(["development", "test", "production"])("accepts NODE_ENV=%s", async (mode) => {
      expect((await loadEnv({ NODE_ENV: mode })).env.NODE_ENV).toBe(mode);
    });

    it.each(["WEB_INTERNAL_URL", "RUST_API_URL"] as const)("keeps %s and treats an empty value as unset", async (key) => {
      expect((await loadEnv({ [key]: "http://10.0.0.5:9000" })).env[key]).toBe("http://10.0.0.5:9000");
      expect((await loadEnv({ [key]: "" })).env[key]).toMatch(/^http:\/\/anticloud-/);
    });

    it("ignores the settings only the Rust services read", async () => {
      const { env } = await loadEnv({ MINIO_PORT: "http", SMTP_URL: "nope", CLAMAV_PORT: "0", FILE_VERSION_LIMIT: "-1" });
      expect(Object.keys(env).filter((k) => /^(MINIO|CLAMAV|EMAIL|SMTP|FILE_VERSION)_/.test(k))).toEqual([]);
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
    });

    it.each([["maybe"], ["2"], ["truthy"], [""]])("rejects ALLOW_SIGNUP=%j", async (raw) => {
      expect(await loadError({ ALLOW_SIGNUP: raw })).toMatch(/- ALLOW_SIGNUP: /);
    });
  });

  describe("required and invalid variables", () => {
    it.each([
      "DATABASE_URL",
      "REDIS_URL",
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "APP_URL",
      "CRON_SECRET",
      "INTERNAL_API_SECRET",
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
      ["BETTER_AUTH_SECRET", "a".repeat(31), "must be at least 32 characters"],
      ["CRON_SECRET", "c".repeat(15), "must be at least 16 characters"],
      ["INTERNAL_API_SECRET", "i".repeat(31), "must be at least 32 characters"],
      ["RUST_API_URL", "nope", "must be a valid URL"],
      ["WEB_INTERNAL_URL", "nope", "must be a valid URL"],
      ["NODE_ENV", "staging", ""],
    ])("rejects %s=%j", async (key, value, detail) => {
      const message = await loadError({ [key]: value });
      expect(message).toContain(`  - ${key}: ${detail}`);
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
});
