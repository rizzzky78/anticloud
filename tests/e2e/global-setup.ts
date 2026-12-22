import { loadTestEnv } from "../setup/load-env";
import { prepareDatabase, TEST_COMPOSE } from "../setup/prepare-db";

/**
 * Checks that the stack under test is up: gateway, Next.js, Rust API and worker
 * from the `e2e` profile of docker-compose.test.yml. scripts/test-runner.ts
 * builds and starts it; nothing is spawned here. The metrics endpoint without its
 * bearer must be refused by the Rust API (401), which proves both upstreams of
 * the gateway.
 */
export default async function globalSetup() {
  const { APP_URL } = loadTestEnv();
  prepareDatabase();

  const status = (path: string) =>
    fetch(new URL(path, APP_URL)).then(
      (res) => res.status,
      () => "unreachable",
    );
  const [web, api] = await Promise.all([status("/sign-in"), status("/api/metrics")]);
  if (web !== 200 || api !== 401) {
    throw new Error(
      `The e2e stack is not ready at ${APP_URL} (/sign-in: ${web}, /api/metrics: ${api}). Run \`bun run test:e2e\`, ` +
        `or start it with: docker ${TEST_COMPOSE.join(" ")} --profile e2e up -d --build --wait`,
    );
  }
}
