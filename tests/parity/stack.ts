/**
 * Local driver of the parity gate G4: builds the seeded snapshot, restores it into both slots and
 * replays the recorded set (docker-compose.yml in this directory).
 *
 *   bun tests/parity/stack.ts snapshot      seed once and record the request set
 *   bun tests/parity/stack.ts self-check    TS against TS, expects 0 diffs
 *   bun tests/parity/stack.ts replay        TS against Rust, expects 0 unexplained diffs
 *   bun tests/parity/stack.ts down          remove the containers and their volumes
 *
 * Extra arguments go to replay.ts (`--only "share**"`). Images it expects:
 *   anticloud-parity-ts   git archive e2aeced | docker build --target runner -t anticloud-parity-ts -
 *   anticloud-e2e-*       docker-compose.test.yml, profile `e2e`
 *
 * Secrets are random, generated once into `.env.parity` (gitignored).
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

const DIR = import.meta.dirname;
const ROOT = resolve(DIR, "../..");
const ENV_FILE = resolve(DIR, ".env.parity");
const SNAPSHOT_DB = "parity_snapshot";

function loadEnv(): Record<string, string> {
  if (!existsSync(ENV_FILE)) {
    const secret = () => randomBytes(24).toString("hex");
    const values = {
      PARITY_DB_PASSWORD: secret(),
      SEED_PASSWORD: secret(),
      BETTER_AUTH_SECRET: secret(),
      CRON_SECRET: secret(),
      INTERNAL_API_SECRET: secret(),
      MINIO_ACCESS_KEY: "parity",
      MINIO_SECRET_KEY: secret(),
      MINIO_BUCKET: "parity",
      MINIO_USE_SSL: "false",
      FILE_VERSION_LIMIT: "5",
      ALLOW_SIGNUP: "true",
    };
    writeFileSync(ENV_FILE, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
  }
  return parseEnv(readFileSync(ENV_FILE, "utf8")) as Record<string, string>;
}

const parityEnv = loadEnv();

function run(command: string, args: string[], extra: Record<string, string> = {}): void {
  console.log(`> ${command} ${args.join(" ")}`);
  const { status, error } = spawnSync(command, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...extra } });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}

function compose(args: string[], extra: Record<string, string> = {}): void {
  run("docker", ["compose", "--env-file", ENV_FILE, "-f", resolve(DIR, "docker-compose.yml"), ...args], extra);
}

const APPS = ["a-ts", "b-ts", "anticloud-gateway", "anticloud-production", "anticloud-api"];
const ALL_PROFILES = ["--profile", "self", "--profile", "rust", "--profile", "tools"];

function sql(database: string, ...statements: string[]): void {
  compose(["exec", "-T", "postgres", "psql", "-U", "parity", "-d", database, "-qv", "ON_ERROR_STOP=1", ...statements.flatMap((s) => ["-c", s])]);
}

function copyVolumes(script: string): void {
  compose(["run", "--rm", "volumes-copy", script]);
}

function hostUrl(database: string): string {
  return `postgresql://parity:${parityEnv.PARITY_DB_PASSWORD}@localhost:55450/${database}`;
}

/**
 * Rows the demo seed does not create: a finished archive job of the viewer (its object is an
 * existing upload), a quarantined file and a compression derivative.
 */
const EXTRA_FIXTURES = [
  `INSERT INTO job (id, type, status, payload, result, attempts, "completedAt", "createdAt", "updatedAt")
   SELECT 'parity-archive', 'BULK_ARCHIVE', 'COMPLETED', jsonb_build_object('userId', u.id, 'fileIds', jsonb_build_array(f.id)),
          jsonb_build_object('archiveKey', f."objectKey"), 1, now(), now(), now()
   FROM "user" u, file f WHERE u.username = 'nadia.rahman' AND f."displayName" = 'legacy-build-notes.txt'`,
  `UPDATE file SET "scanStatus" = 'INFECTED', "scanSignature" = 'Parity.Test', "scannedAt" = now()
   WHERE "displayName" = 'Event wristband proofs.jpg'`,
  `UPDATE file SET "derivedFromId" = (SELECT id FROM file WHERE "displayName" = 'desk-flatlay.jpg' LIMIT 1)
   WHERE "displayName" = 'workspace-laptop.jpg'`,
];

/** Seed a fresh database and bucket through slot `a`, keep them as the snapshot, record the set. */
function snapshot(): void {
  compose([...ALL_PROFILES, "down", "--volumes"]);
  compose(["up", "-d", "--wait", "postgres", "redis-a", "minio-a"]);
  sql("postgres", `CREATE DATABASE ${SNAPSHOT_DB}`);
  compose(["run", "--rm", "migrate"]);
  /** The web server creates the bucket when it boots. */
  compose(["up", "-d", "--wait", "a-ts"], { PARITY_A_DB: SNAPSHOT_DB });
  run("bun", ["run", "scripts/seed.ts"], {
    ...parityEnv,
    NODE_ENV: "production",
    DATABASE_URL: hostUrl(SNAPSHOT_DB),
    REDIS_URL: "redis://localhost:56391/0",
    MINIO_ENDPOINT: "localhost",
    MINIO_PORT: "59021",
    APP_URL: "http://localhost:3201",
    BETTER_AUTH_URL: "http://localhost:3201",
    CLAMAV_HOST: "",
  });
  sql(SNAPSHOT_DB, ...EXTRA_FIXTURES);
  compose(["stop", "a-ts", "minio-a"]);
  copyVolumes("cp -a /a/. /snapshot/");
  run("bun", ["tests/parity/record.ts"], {
    PARITY_DATABASE_URL: hostUrl(SNAPSHOT_DB),
    PARITY_BETTER_AUTH_SECRET: parityEnv.BETTER_AUTH_SECRET,
  });
}

/** Put both slots back to the snapshot: the request set mutates, so every run starts here. */
function restore(): void {
  compose([...ALL_PROFILES, "rm", "--stop", "--force", ...APPS, "minio-a", "minio-b", "redis-a", "redis-b"]);
  compose(["up", "-d", "--wait", "postgres"]);
  sql(
    "postgres",
    "DROP DATABASE IF EXISTS parity_a WITH (FORCE)",
    "DROP DATABASE IF EXISTS parity_b WITH (FORCE)",
    `CREATE DATABASE parity_a TEMPLATE ${SNAPSHOT_DB}`,
    `CREATE DATABASE parity_b TEMPLATE ${SNAPSHOT_DB}`,
  );
  copyVolumes("for s in a b; do find /$s -mindepth 1 -delete; cp -a /snapshot/. /$s/; done");
  compose(["up", "-d", "--wait", "redis-a", "redis-b", "minio-a", "minio-b"]);
}

function replay(profile: "self" | "rust", args: string[]): void {
  restore();
  const [slotB, webB] = profile === "self" ? ["b-ts", "b-ts"] : ["anticloud-gateway", "anticloud-production"];
  compose(["--profile", profile, "up", "-d", "--wait", "a-ts", slotB]);
  const manifests = { a: "a-ts", b: webB };
  for (const [slot, service] of Object.entries(manifests)) {
    compose(["--profile", profile, "cp", `${service}:/app/.next/server/server-reference-manifest.json`, `tests/parity/${slot}.manifest.json`]);
  }
  run("bun", ["tests/parity/replay.ts", ...args], {
    SEED_PASSWORD: parityEnv.SEED_PASSWORD,
    PARITY_CRON_SECRET: parityEnv.CRON_SECRET,
    PARITY_A_URL: "http://localhost:3201",
    PARITY_B_URL: "http://localhost:3202",
    PARITY_A_MANIFEST: "tests/parity/a.manifest.json",
    PARITY_B_MANIFEST: "tests/parity/b.manifest.json",
  });
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "snapshot":
    snapshot();
    break;
  case "self-check":
    replay("self", ["--self-check", ...rest]);
    break;
  case "replay":
    replay("rust", rest);
    break;
  case "down":
    compose([...ALL_PROFILES, "down", "--volumes"]);
    break;
  default:
    console.error("usage: bun tests/parity/stack.ts snapshot | self-check | replay | down [replay.ts arguments]");
    process.exit(2);
}
