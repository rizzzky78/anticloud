import { defineConfig, devices } from "@playwright/test";
import { loadTestEnv } from "./tests/setup/load-env";

/**
 * End-to-end suite: a real browser on the host against the production topology
 * (Caddy gateway, Next.js, Rust API and worker) from the `e2e` profile of
 * docker-compose.test.yml. No request is intercepted or stubbed.
 *
 * scripts/test-runner.ts builds, starts and stops that stack; running
 * `bunx playwright test` directly expects it to be up (tests/e2e/global-setup.ts).
 */
const testEnv = loadTestEnv();
const baseURL = testEnv.APP_URL ?? `http://localhost:${testEnv.E2E_PORT ?? 3100}`;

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
    /** Headless Chromium denies the clipboard otherwise, and "copied" toasts only appear after a real copy. */
    permissions: ["clipboard-read", "clipboard-write"],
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
});
