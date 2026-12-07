import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { loadTestEnv } from "../setup/load-env";
import { prepareDatabase } from "../setup/prepare-db";

/**
 * Stop the worker and everything it started. On Windows the worker runs
 * behind `cmd.exe` (`shell: true`), so `child.kill()` would only end the
 * shell and leave `bun run worker.ts` running: an orphan that keeps draining
 * the test Redis queue and breaks later integration runs. `taskkill /T`
 * ends the whole tree. Synchronous, so it also works from an `exit` hook.
 */
function stopTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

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

  // Safety net: even if Playwright exits without running the teardown
  // (crash, Ctrl+C, a failed setup project), the worker goes with it.
  const onExit = () => stopTree(worker);
  process.once("exit", onExit);

  return async () => {
    process.removeListener("exit", onExit);
    stopTree(worker);
  };
}
