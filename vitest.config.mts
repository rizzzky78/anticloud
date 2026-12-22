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
const alias = {
  "@": root,
  // Next.js bundles this marker package itself, so Vite cannot resolve it from node_modules.
  "server-only": fileURLToPath(import.meta.resolve("next/dist/compiled/server-only/empty.js")),
};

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
          // Typing-heavy dialogs pass 5 s when the shards share a busy machine.
          testTimeout: 20_000,
          setupFiles: ["tests/setup/next-mocks.ts", "tests/setup/components.ts"],
        },
      },
    ],
  },
});
