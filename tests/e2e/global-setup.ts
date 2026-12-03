import { spawn, type ChildProcess } from "node:child_process";
import { loadTestEnv } from "../setup/load-env";
import { prepareDatabase } from "../setup/prepare-db";

/**
 * Prepares the schema and starts the real background worker (compression,
 * bulk ZIPs, thumbnails, maintenance) for the duration of the e2e run.
 */
export default async function globalSetup() {
  const env = loadTestEnv();
  prepareDatabase();

  const worker: ChildProcess = spawn("bun", ["run", "worker.ts"], {
    env: { ...process.env, ...env, NODE_ENV: "production" },
    stdio: ["ignore", "inherit", "inherit"],
    shell: process.platform === "win32",
  });

  return async () => {
    if (!worker.killed) worker.kill();
  };
}
