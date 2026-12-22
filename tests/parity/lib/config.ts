/**
 * Environment of the parity harness. Nothing secret is stored in the repository or in the
 * recorded set: passwords and bearer secrets are read here at run time only.
 */

export interface TargetConfig {
  name: "a" | "b";
  /** Base URL the harness talks to (the app's public entry: Next.js before R12, Caddy after). */
  baseUrl: string;
  /** Origins that may appear inside bodies (share URLs use `APP_URL`), masked as `<origin>`. */
  origins: string[];
  /** Path to the build's `.next/server/server-reference-manifest.json`. */
  manifestPath: string;
}

export interface ReplayConfig {
  a: TargetConfig;
  b: TargetConfig;
  password: string;
  cronSecret: string | null;
  delayMs: number;
  timeoutMs: number;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set (see tests/parity/README.md)`);
  return value;
}

function origins(name: string, baseUrl: string): string[] {
  const extra = (process.env[name] ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => new URL(o).origin);
  return [...new Set([new URL(baseUrl).origin, ...extra])];
}

function target(name: "a" | "b"): TargetConfig {
  const upper = name.toUpperCase();
  const baseUrl = required(`PARITY_${upper}_URL`).replace(/\/+$/, "");
  return {
    name,
    baseUrl,
    origins: origins(`PARITY_${upper}_ORIGINS`, baseUrl),
    manifestPath: required(`PARITY_${upper}_MANIFEST`),
  };
}

export function replayConfig(): ReplayConfig {
  const password = required("SEED_PASSWORD");
  return {
    a: target("a"),
    b: target("b"),
    password,
    cronSecret: process.env.PARITY_CRON_SECRET?.trim() || null,
    delayMs: Number(process.env.PARITY_DELAY_MS ?? "0") || 0,
    timeoutMs: Number(process.env.PARITY_TIMEOUT_MS ?? "30000") || 30000,
  };
}

export interface RecordConfig {
  databaseUrl: string;
  /** The snapshot's BETTER_AUTH_SECRET, to rebuild URL tokens of nonce share links. Optional. */
  betterAuthSecret: string | null;
}

export function recordConfig(): RecordConfig {
  return {
    databaseUrl: required("PARITY_DATABASE_URL"),
    betterAuthSecret: process.env.PARITY_BETTER_AUTH_SECRET?.trim() || null,
  };
}

/** Where every generated artefact goes (gitignored). */
export const OUT_DIR = new URL("../out/", import.meta.url);
export const REQUEST_SET_PATH = new URL("../out/requests.json", import.meta.url);
export const ACCEPTED_DIFFS_PATH = new URL("../accepted-diffs.json", import.meta.url);
export const OPENAPI_PATH = new URL("../../../backend/openapi.json", import.meta.url);
export const ACTIONS_DIR = new URL("../../../actions/", import.meta.url);
