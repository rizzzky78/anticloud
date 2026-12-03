import { defineConfig, devices } from "@playwright/test";
import { loadTestEnv } from "./tests/setup/load-env";

/**
 * End-to-end suite: the production standalone build of the app
 * plus the background worker, against the disposable services from
 * docker-compose.test.yml. No request is intercepted or stubbed.
 *
 * scripts/test-runner.ts builds once and sets E2E_BUILD=0; running
 * `bunx playwright test` directly builds first.
 */
const testEnv = loadTestEnv();
const port = Number(testEnv.E2E_PORT ?? 3100);
const baseURL = testEnv.APP_URL ?? `http://localhost:${port}`;
const serverEnv = {
  ...process.env,
  ...testEnv,
  NODE_ENV: "production",
  PORT: String(port),
  HOSTNAME: "127.0.0.1",
} as Record<string, string>;
// Same runtime as the Docker runner image: the standalone server under Bun.
const start = "bun run tests/e2e/support/server.ts";

export default defineConfig({
  testDir: "tests/e2e",
  outputDir: "test-results/e2e-artifacts",
  globalSetup: "./tests/e2e/global-setup.ts",
  // One shared database: specs run one at a time, each seeding its own data.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ["list"],
    ["json", { outputFile: "test-results/playwright.json" }],
    ["html", { outputFolder: "playwright-report", open: "never" }],
  ],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    { name: "setup", testMatch: /.*\.setup\.ts/ },
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
      testIgnore: /.*\.setup\.ts/,
    },
  ],
  webServer: {
    command: process.env.E2E_BUILD === "0" ? start : `bun run build && ${start}`,
    url: `${baseURL}/sign-in`,
    env: serverEnv,
    timeout: 600_000,
    reuseExistingServer: false,
    stdout: "pipe",
    stderr: "pipe",
  },
});
