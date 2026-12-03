import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Loads `.env.test` and enforces the safety guards every test entry point
 * shares (Vitest, Playwright and scripts/test-runner.ts).
 *
 * Values from the file OVERRIDE the shell, so a DATABASE_URL exported for
 * development can never leak into a destructive test run.
 */
export const ENV_TEST_FILE = resolve(process.cwd(), ".env.test");

export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function assertSafeTestEnv(vars: Record<string, string | undefined>): void {
  const problems: string[] = [];
  try {
    const dbName = new URL(vars.DATABASE_URL ?? "").pathname.replace(/^\//, "");
    if (!dbName.endsWith("_test")) problems.push(`DATABASE_URL database "${dbName}" must end with "_test"`);
  } catch {
    problems.push("DATABASE_URL is missing or not a URL");
  }
  if (!vars.MINIO_BUCKET?.includes("test")) problems.push("MINIO_BUCKET must contain \"test\"");
  if (!vars.REDIS_URL) problems.push("REDIS_URL is required");
  if (problems.length) {
    throw new Error(`Refusing to run tests against a non-test environment:\n  - ${problems.join("\n  - ")}`);
  }
}

/** Read `.env.test`, validate it and copy it into `process.env`. */
export function loadTestEnv(): Record<string, string> {
  if (!existsSync(ENV_TEST_FILE)) {
    throw new Error(
      "Missing .env.test. Create it with:  cp .env.test.example .env.test  (then set the two secrets).",
    );
  }
  const vars = parseEnvFile(readFileSync(ENV_TEST_FILE, "utf8"));
  assertSafeTestEnv(vars);
  for (const [k, v] of Object.entries(vars)) process.env[k] = v;
  return vars;
}
