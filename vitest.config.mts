import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { loadTestEnv } from "./tests/setup/load-env";

/**
 * Three projects, run together by `bun run test` (scripts/test-runner.ts):
 *
 *  unit         pure functions in lib/ — no I/O, fully parallel
 *  integration  server actions, route handlers and lib modules against REAL
 *               Postgres / Redis / MinIO (docker-compose.test.yml); serial
 *  components   React client components in jsdom with Testing Library
 */
const testEnv = loadTestEnv();
const root = fileURLToPath(new URL(".", import.meta.url));
const alias = { "@": root };

export default defineConfig({
  plugins: [react()],
  resolve: { alias },
  test: {
    env: testEnv,
    reporters: ["default"],
    restoreMocks: true,
    includeTaskLocation: true,
    coverage: {
      provider: "v8",
      reportsDirectory: "test-results/coverage",
      include: ["lib/**", "actions/**", "app/api/**", "components/**", "proxy.ts"],
      exclude: ["components/ui/**", "**/*.d.ts", "**/README.md"],
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: ["tests/unit/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          environment: "node",
          include: ["tests/integration/**/*.test.ts"],
          globalSetup: ["tests/setup/integration-global.ts"],
          setupFiles: ["tests/setup/next-mocks.ts", "tests/setup/integration.ts"],
          // One real database: files run one after another, each from a clean state.
          fileParallelism: false,
          maxWorkers: 1,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: "components",
          environment: "jsdom",
          include: ["tests/components/**/*.test.tsx"],
          setupFiles: ["tests/setup/next-mocks.ts", "tests/setup/components.ts"],
        },
      },
    ],
  },
});
