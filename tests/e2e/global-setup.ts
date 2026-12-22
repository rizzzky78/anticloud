import { loadTestEnv } from "../setup/load-env";
import { prepareDatabase } from "../setup/prepare-db";

/**
 * Prepares the schema for the e2e run.
 *
 * Background jobs (compression, bulk ZIPs, thumbnails, scans, maintenance) run in the Rust
 * worker since RUST_MIGRATION.md R12.5, so the run expects the Rust stack (gateway, API and
 * worker) to be up against the test database and Redis, as in the R13 parity run. Nothing is
 * spawned here any more.
 */
export default async function globalSetup() {
  loadTestEnv();
  prepareDatabase();
}
