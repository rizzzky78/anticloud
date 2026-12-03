/**
 * Starts the production standalone server exactly like the Docker runner
 * image: `.next/standalone/server.js` with `public/` and `.next/static`
 * copied next to it (see Dockerfile). Used as Playwright's webServer.
 */
import { cpSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

const root = process.cwd();
const standalone = join(root, ".next", "standalone");
if (!existsSync(join(standalone, "server.js"))) {
  console.error("No standalone build found. Run `bun run build` first.");
  process.exit(1);
}
cpSync(join(root, "public"), join(standalone, "public"), { recursive: true });
cpSync(join(root, ".next", "static"), join(standalone, ".next", "static"), { recursive: true });

const child = spawn("bun", ["run", "server.js"], { cwd: standalone, env: process.env, stdio: "inherit" });
const stop = () => child.kill();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
child.on("exit", (code) => process.exit(code ?? 0));
