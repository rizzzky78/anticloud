import { spawnSync } from "node:child_process";
import { loadTestEnv } from "./load-env";

/** `docker compose` arguments every test entry point uses for the disposable stack. */
export const TEST_COMPOSE = ["compose", "--env-file", ".env.test", "-f", "docker-compose.test.yml"];

/**
 * Generates the Prisma client and applies the pending migrations with
 * `anticloud-cli db migrate`, the only owner of the schema (RUST_MIGRATION.md
 * R1.2), in the one-shot `anticloud-migrate` container.
 *
 * Non-destructive on purpose: the test containers keep their data on tmpfs,
 * so freshly created services are already empty and rows are truncated between
 * test files (tests/helpers/reset.ts).
 *
 * Skipped when TEST_DB_READY=1 — scripts/test-runner.ts prepares the schema
 * once per run and sets that flag for the Vitest and Playwright phases.
 *
 * @param build rebuild the CLI image first, so new migrations are never missed;
 *              otherwise it is built only when it does not exist yet.
 */
export function prepareDatabase(build = false): void {
  if (process.env.TEST_DB_READY === "1") return;
  const env = { ...process.env, ...loadTestEnv() };
  const run = (cmd: string, args: string[], hint = "") => {
    const res = spawnSync(cmd, args, { env, stdio: "inherit", shell: process.platform === "win32" });
    if (res.status !== 0) throw new Error(`Database preparation failed: ${cmd} ${args.join(" ")}${hint}`);
  };
  run("bunx", ["prisma", "generate"]);
  run(
    "docker",
    [...TEST_COMPOSE, "run", "--rm", ...(build ? ["--build"] : []), "anticloud-migrate"],
    "\nIf the schema was created by an older checkout, recreate the services: bun run test:services:down",
  );
  process.env.TEST_DB_READY = "1";
}
