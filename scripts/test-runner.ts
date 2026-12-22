/**
 * Single entry point for the whole test suite:  bun run test
 *
 * Runs every section in order, never stops at the first failing section, and
 * finishes with one consolidated report (console + test-results/REPORT.md +
 * test-results/report.json) listing each failure with a copy-paste command
 * that re-runs only that test — the loop for fixing issues one by one.
 *
 * Sections:
 *   1 preflight   .env.test present and pointing at test-only resources
 *   2 services    docker compose -f docker-compose.test.yml up --wait
 *   3 schema      prisma generate + anticloud-cli db migrate (one-shot container)
 *   4 unit        Vitest project "unit"
 *   5 integration Vitest project "integration"   (real Postgres/Redis/MinIO)
 *   6 components  Vitest project "components"    (jsdom)
 *   7 build       production images of the e2e stack (web, Rust API and worker)
 *   8 e2e         Playwright (chromium, auto-installed if missing) on the host against that
 *                 stack behind the Caddy gateway (docker-compose.test.yml, profile "e2e")
 *
 * Flags:
 *   --only=unit,integration,components,e2e   run a subset of suites
 *   --filter=<text>     only test files whose path contains <text>
 *   --grep=<text>       only tests whose name matches <text>
 *   --no-services       services (and the e2e stack) are already running (skip docker)
 *   --no-build          reuse the existing images
 *   --coverage          collect V8 coverage for the Vitest suites
 *   --down              stop the test containers afterwards
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import Redis from "ioredis";
import { loadTestEnv } from "../tests/setup/load-env";
import { prepareDatabase, TEST_COMPOSE } from "../tests/setup/prepare-db";

type Suite = "unit" | "integration" | "components" | "e2e";
const ALL_SUITES: Suite[] = ["unit", "integration", "components", "e2e"];
type Status = "passed" | "failed" | "skipped";

interface TestCase {
  suite: Suite;
  file: string;
  title: string[];
  status: Status;
  durationMs: number;
  line?: number;
  error?: string;
}

interface Section {
  name: string;
  status: Status;
  durationMs: number;
  note?: string;
}

const ROOT = process.cwd();
const OUT = resolve(ROOT, "test-results");

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
  const only = get("only")?.split(",").map((s) => s.trim()) as Suite[] | undefined;
  const bad = only?.filter((s) => !ALL_SUITES.includes(s));
  if (bad?.length) throw new Error(`Unknown suite(s) in --only: ${bad.join(", ")}`);
  return {
    suites: only?.length ? only : ALL_SUITES,
    filter: get("filter"),
    grep: get("grep"),
    services: !args.includes("--no-services"),
    build: !args.includes("--no-build"),
    coverage: args.includes("--coverage"),
    down: args.includes("--down"),
  };
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): number {
  const res = spawnSync(cmd, args, { env, stdio: "inherit", shell: process.platform === "win32" });
  return res.status ?? 1;
}

/** Images of the Rust backend, and the services that make up the e2e stack. */
const RUST_IMAGES = ["anticloud-migrate", "anticloud-api", "anticloud-worker-rs"];
const E2E_SERVICES = ["anticloud-api", "anticloud-worker-rs", "anticloud-production", "anticloud-gateway"];

const compose = (...args: string[]) => run("docker", [...TEST_COMPOSE, ...args], process.env);

/** Names of the compose services running right now. */
function runningServices(): string[] {
  const args = [...TEST_COMPOSE, "--profile", "e2e", "ps", "--services", "--status", "running"];
  const res = spawnSync("docker", args, { encoding: "utf8", shell: process.platform === "win32" });
  return (res.stdout ?? "").split(/\r?\n/).filter(Boolean);
}

/** Full container logs into test-results/e2e-stack.log, and the last lines on the console. */
function dumpStackLogs() {
  const args = [...TEST_COMPOSE, "--profile", "e2e", "logs", "--no-color", ...E2E_SERVICES, "anticloud-migrate"];
  const res = spawnSync("docker", args, { encoding: "utf8", shell: process.platform === "win32", maxBuffer: 256 * 1024 * 1024 });
  const log = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  writeFileSync(resolve(OUT, "e2e-stack.log"), log);
  console.error(`\n  Container logs (last lines; all of them: test-results/e2e-stack.log)\n${log.split("\n").slice(-60).join("\n")}`);
}

function banner(text: string) {
  const line = "=".repeat(78);
  console.log(`\n${line}\n  ${text}\n${line}`);
}

async function timed(sections: Section[], name: string, fn: () => Promise<Status | { status: Status; note?: string }>) {
  banner(`[${sections.length + 1}] ${name}`);
  const t0 = Date.now();
  let status: Status = "failed";
  let note: string | undefined;
  try {
    const r = await fn();
    if (typeof r === "string") status = r;
    else ({ status, note } = r);
  } catch (err) {
    note = err instanceof Error ? err.message : String(err);
    console.error(`  ✗ ${note}`);
  }
  sections.push({ name, status, durationMs: Date.now() - t0, note });
  return status;
}

const firstLines = (s: string, n = 12) =>
  s.replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter(Boolean).slice(0, n).join("\n");

// ---------------------------------------------------------------- vitest json
interface VitestJson {
  testResults: {
    name: string;
    message?: string;
    status: string;
    assertionResults: {
      ancestorTitles: string[];
      title: string;
      status: string;
      duration?: number | null;
      failureMessages: string[];
      location?: { line: number; column: number } | null;
    }[];
  }[];
}

function readVitest(path: string, suite: Suite): TestCase[] {
  if (!existsSync(path)) return [];
  const json = JSON.parse(readFileSync(path, "utf8")) as VitestJson;
  const cases: TestCase[] = [];
  for (const file of json.testResults) {
    const rel = relative(ROOT, file.name).replace(/\\/g, "/");
    if (!file.assertionResults.length && file.status === "failed") {
      cases.push({ suite, file: rel, title: ["(file failed to load)"], status: "failed", durationMs: 0, error: firstLines(file.message ?? "", 20) });
    }
    for (const a of file.assertionResults) {
      cases.push({
        suite,
        file: rel,
        title: [...a.ancestorTitles, a.title],
        status: a.status === "passed" ? "passed" : a.status === "failed" ? "failed" : "skipped",
        durationMs: a.duration ?? 0,
        line: a.location?.line,
        error: a.failureMessages.length ? firstLines(a.failureMessages.join("\n")) : undefined,
      });
    }
  }
  return cases;
}

// ------------------------------------------------------------ playwright json
interface PwSuite {
  title: string;
  file?: string;
  specs?: { title: string; file: string; line: number; tests: { projectName: string; status: string; results: { status: string; duration: number; error?: { message?: string; stack?: string } }[] }[] }[];
  suites?: PwSuite[];
}

function readPlaywright(path: string): TestCase[] {
  if (!existsSync(path)) return [];
  const json = JSON.parse(readFileSync(path, "utf8")) as { suites?: PwSuite[]; errors?: { message?: string }[] };
  const cases: TestCase[] = [];
  const walk = (s: PwSuite, titles: string[]) => {
    for (const spec of s.specs ?? []) {
      for (const t of spec.tests) {
        const last = t.results.at(-1);
        const status: Status =
          t.status === "expected" || t.status === "flaky" ? "passed" : t.status === "skipped" ? "skipped" : "failed";
        cases.push({
          suite: "e2e",
          file: `tests/e2e/${spec.file}`.replace(/\\/g, "/"),
          title: [`[${t.projectName}]`, ...titles, spec.title],
          status,
          durationMs: t.results.reduce((n, r) => n + r.duration, 0),
          line: spec.line,
          error: status === "failed" ? firstLines(last?.error?.message ?? last?.error?.stack ?? "failed") : undefined,
        });
      }
    }
    for (const child of s.suites ?? []) walk(child, child.title && !child.file ? [...titles, child.title] : titles);
  };
  for (const s of json.suites ?? []) walk(s, []);
  for (const e of json.errors ?? []) {
    cases.push({ suite: "e2e", file: "(playwright)", title: ["global error"], status: "failed", durationMs: 0, error: firstLines(e.message ?? "") });
  }
  return cases;
}

// ------------------------------------------------------------------- report
function rerunCommand(c: TestCase): string {
  const name = c.title.filter((t) => !t.startsWith("[")).join(" ").replace(/"/g, '\\"');
  return `bun run test --only=${c.suite} --no-build --filter=${c.file} --grep="${name}"`;
}

function writeReport(sections: Section[], cases: TestCase[], startedAt: Date) {
  const count = (list: TestCase[], s: Status) => list.filter((c) => c.status === s).length;
  const failed = cases.filter((c) => c.status === "failed");
  const sectionFailed = sections.some((s) => s.status === "failed");
  const verdict = failed.length || sectionFailed ? "FAILED" : "PASSED";
  const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${n}ms`);

  const md: string[] = [];
  md.push(`# Test report — ${verdict}`, "", `Started ${startedAt.toISOString()}, finished ${new Date().toISOString()}.`, "");
  md.push(`**${count(cases, "passed")} passed, ${failed.length} failed, ${count(cases, "skipped")} skipped** of ${cases.length} tests.`, "");
  md.push("## Sections", "", "| # | Section | Status | Duration | Note |", "|---|---|---|---|---|");
  sections.forEach((s, i) => md.push(`| ${i + 1} | ${s.name} | ${s.status} | ${ms(s.durationMs)} | ${(s.note ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")} |`));
  md.push("");

  for (const suite of ALL_SUITES) {
    const list = cases.filter((c) => c.suite === suite);
    if (!list.length) continue;
    md.push(`## ${suite} — ${count(list, "passed")}/${list.length} passed`, "");
    const files = [...new Set(list.map((c) => c.file))].sort();
    md.push("| File | Passed | Failed | Skipped |", "|---|---|---|---|");
    for (const f of files) {
      const fl = list.filter((c) => c.file === f);
      md.push(`| ${f} | ${count(fl, "passed")} | ${count(fl, "failed")} | ${count(fl, "skipped")} |`);
    }
    md.push("");
  }

  if (failed.length) {
    md.push("## Failures", "");
    failed.forEach((c, i) => {
      md.push(`### F${i + 1}. ${c.title.join(" › ")}`, "", `- Suite: ${c.suite}`, `- Location: ${c.file}${c.line ? `:${c.line}` : ""}`, `- Re-run: \`${rerunCommand(c)}\``, "", "```", c.error ?? "", "```", "");
    });
  }

  mkdirSync(OUT, { recursive: true });
  writeFileSync(resolve(OUT, "REPORT.md"), md.join("\n"));
  writeFileSync(resolve(OUT, "report.json"), JSON.stringify({ verdict, startedAt, sections, cases }, null, 2));

  banner(`FINAL TEST REPORT — ${verdict}`);
  sections.forEach((s, i) =>
    console.log(`  ${String(i + 1).padStart(2)}. ${s.status === "passed" ? "✓" : s.status === "failed" ? "✗" : "-"} ${s.name.padEnd(14)} ${ms(s.durationMs).padStart(8)}  ${s.note ?? ""}`),
  );
  console.log("");
  for (const suite of ALL_SUITES) {
    const list = cases.filter((c) => c.suite === suite);
    if (list.length) console.log(`  ${suite.padEnd(12)} ${count(list, "passed")} passed, ${count(list, "failed")} failed, ${count(list, "skipped")} skipped`);
  }
  if (failed.length) {
    console.log(`\n  Failures (${failed.length}):`);
    failed.forEach((c, i) => {
      console.log(`\n  F${i + 1}. ${c.title.join(" › ")}\n      at ${c.file}${c.line ? `:${c.line}` : ""}`);
      console.log((c.error ?? "").split("\n").slice(0, 4).map((l) => `      ${l}`).join("\n"));
      console.log(`      re-run: ${rerunCommand(c)}`);
    });
  }
  console.log(`\n  Full report: test-results/REPORT.md   (Playwright HTML: playwright-report/index.html)\n`);
  return verdict === "PASSED" ? 0 : 1;
}

/** MinIO has no container healthcheck (distroless image): poll its readiness probe. */
async function waitForStorage(vars: Record<string, string>, timeoutMs = 60_000): Promise<boolean> {
  const url = `${vars.MINIO_USE_SSL === "true" ? "https" : "http"}://${vars.MINIO_ENDPOINT}:${vars.MINIO_PORT}/minio/health/ready`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return true;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

// --------------------------------------------------------------------- main
/**
 * Background-job consumers already attached to the test Redis (a worker left
 * behind by an aborted e2e run, or a dev worker pointed at the wrong URL).
 * They drain `job:queue` and process jobs mid-test, so integration tests that
 * assert on the queue fail in confusing ways. The worker blocks on BLMOVE.
 */
async function strayJobConsumers(redisUrl: string): Promise<string[]> {
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    const list = (await redis.client("LIST")) as string;
    return list
      .split("\n")
      .filter((line) => /\bcmd=blmove\b/.test(line))
      .map((line) => line.match(/\baddr=(\S+)/)?.[1] ?? "unknown");
  } catch {
    return []; // Redis unreachable: the integration suite reports that itself.
  } finally {
    redis.disconnect();
  }
}

async function main() {
  const opts = parseArgs();
  const startedAt = new Date();
  const sections: Section[] = [];
  const cases: TestCase[] = [];
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  let testEnv: Record<string, string> = {};
  const ok = await timed(sections, "preflight", async () => {
    testEnv = loadTestEnv();
    return "passed";
  });
  if (ok !== "passed") process.exit(writeReport(sections, cases, startedAt));
  const env = { ...process.env, ...testEnv, TEST_DB_READY: "1", VITE_CONFIG_NATIVE_IGNORE_WARNING: "true" };

  const needsServices = opts.suites.some((s) => s !== "unit" && s !== "components");
  const servicesOk = await timed(sections, "services", async () => {
    if (!opts.services || !needsServices) return { status: "skipped", note: opts.services ? "not needed" : "--no-services" };
    if (compose("up", "-d", "--wait") !== 0) return "failed";
    return (await waitForStorage(testEnv)) ? "passed" : { status: "failed", note: "object storage not ready" };
  });

  const schemaOk = await timed(sections, "schema", async () => {
    if (!needsServices) return { status: "skipped", note: "not needed" };
    if (servicesOk === "failed") return { status: "skipped", note: "services unavailable" };
    delete process.env.TEST_DB_READY;
    prepareDatabase(opts.build);
    return "passed";
  });
  const backendReady = schemaOk === "passed";

  const vitestArgs = (suite: Suite) => {
    const a = ["vitest", "run", `--project=${suite}`, "--passWithNoTests", "--reporter=default", "--reporter=json", `--outputFile.json=test-results/vitest-${suite}.json`];
    if (opts.coverage) a.push("--coverage", `--coverage.reportsDirectory=test-results/coverage/${suite}`);
    if (opts.grep) a.push("-t", opts.grep);
    if (opts.filter) a.push(opts.filter);
    return a;
  };

  for (const suite of ["unit", "integration", "components"] as const) {
    if (!opts.suites.includes(suite)) continue;
    await timed(sections, suite, async () => {
      if (suite === "integration" && !backendReady) return { status: "skipped", note: "database not prepared" };
      if (suite === "integration" && testEnv.REDIS_URL) {
        const stray = await strayJobConsumers(testEnv.REDIS_URL);
        if (stray.length) {
          return {
            status: "failed",
            note: `a background worker is consuming the test job queue (${stray.join(", ")}); stop it (e.g. a running anticloud-worker on the test Redis) and re-run`,
          };
        }
      }
      const code = run("bunx", vitestArgs(suite), env);
      const found = readVitest(resolve(OUT, `vitest-${suite}.json`), suite);
      cases.push(...found);
      if (!found.length && code !== 0) return { status: "failed", note: `vitest exited ${code} without results` };
      return found.some((c) => c.status === "failed") || code !== 0 ? "failed" : "passed";
    });
  }

  if (opts.suites.includes("e2e")) {
    const built = await timed(sections, "build", async () => {
      if (!opts.build) return { status: "skipped", note: "--no-build" };
      if (!backendReady) return { status: "skipped", note: "database not prepared" };
      // One after the other: the Rust images share one compile, and running it
      // next to `next build` needs more memory than most machines have.
      return compose("build", ...RUST_IMAGES) === 0 && compose("build", "anticloud-production") === 0 ? "passed" : "failed";
    });
    await timed(sections, "e2e", async () => {
      if (!backendReady) return { status: "skipped", note: "database not prepared" };
      if (built === "failed") return { status: "skipped", note: "build failed" };
      // The browser revision is pinned to the installed @playwright/test; a
      // version bump otherwise fails every spec with "Executable doesn't exist".
      // Idempotent: returns at once when the matching build is present.
      if (run("bunx", ["playwright", "install", "chromium"], process.env) !== 0) {
        return { status: "failed", note: "could not install the Playwright Chromium build" };
      }
      // Stop only what this run starts. A left-over worker would drain the job
      // queue the integration suite asserts on.
      const before = opts.services ? runningServices() : E2E_SERVICES;
      const started = E2E_SERVICES.filter((s) => !before.includes(s));
      const stopStack = () => (started.length && !opts.down ? compose("stop", ...started) : 0);
      if (opts.services && compose("up", "-d", "--wait", ...E2E_SERVICES) !== 0) {
        dumpStackLogs();
        stopStack();
        return { status: "failed", note: "the e2e stack did not become ready" };
      }
      const a = ["playwright", "test", "--pass-with-no-tests"];
      if (opts.grep) a.push("--grep", opts.grep);
      if (opts.filter) a.push(opts.filter.replace(/^tests\/e2e\//, ""));
      const code = run("bunx", a, env);
      const found = readPlaywright(resolve(OUT, "playwright.json"));
      cases.push(...found);
      if (code !== 0) dumpStackLogs();
      stopStack();
      if (!found.length && code !== 0) return { status: "failed", note: `playwright exited ${code} without results` };
      return found.some((c) => c.status === "failed") || code !== 0 ? "failed" : "passed";
    });
  }

  if (opts.down) compose("--profile", "e2e", "down", "-v");
  process.exit(writeReport(sections, cases, startedAt));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
