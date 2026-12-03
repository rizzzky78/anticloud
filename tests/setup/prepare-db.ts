import { spawnSync } from "node:child_process";
import { loadTestEnv } from "./load-env";

/**
 * Brings the test database schema to the current `prisma/schema.prisma` and
 * installs the full-text-search column/index.
 *
 * Non-destructive on purpose: the test containers keep their data on tmpfs,
 * so a fresh `docker compose -f docker-compose.test.yml up` is already empty
 * and rows are truncated between test files (tests/helpers/reset.ts). If a
 * schema change cannot be applied without data loss, recreate the services:
 * `bun run test:services:down` then run the suite again.
 *
 * Skipped when TEST_DB_READY=1 — scripts/test-runner.ts prepares the schema
 * once per run and sets that flag for the Vitest and Playwright phases.
 */
export function prepareDatabase(): void {
  if (process.env.TEST_DB_READY === "1") return;
  const env = { ...process.env, ...loadTestEnv() };
  const run = (cmd: string, args: string[]) => {
    const res = spawnSync(cmd, args, { env, stdio: "inherit", shell: process.platform === "win32" });
    if (res.status !== 0) throw new Error(`Database preparation failed: ${cmd} ${args.join(" ")}`);
  };
  run("bunx", ["prisma", "generate"]);
  run("bunx", ["prisma", "db", "push"]);
  run("bun", ["run", "scripts/setup-fts.ts"]);
  process.env.TEST_DB_READY = "1";
}
