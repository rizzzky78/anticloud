/**
 * Record the request set (gate G4): discover seed fixtures in the snapshot database, build the
 * catalogue, attach the Rust operations each entry exercises, and write
 *
 *   tests/parity/out/requests.json   the set the replayer sends
 *   tests/parity/out/coverage.md     operations not exercised, entries skipped
 *
 *   PARITY_DATABASE_URL=… [PARITY_BETTER_AUTH_SECRET=…] bun tests/parity/record.ts
 *
 * Point PARITY_DATABASE_URL at one of the two snapshot copies (or the snapshot itself) before
 * any replay has run against it, since replays mutate.
 */

import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";

import { buildCatalog } from "./lib/catalog";
import { ACTIONS_DIR, OPENAPI_PATH, OUT_DIR, REQUEST_SET_PATH, recordConfig } from "./lib/config";
import { attachCoverage, loadOperations, renderCoverage, scanWrappers } from "./lib/coverage";
import { discoverFixtures } from "./lib/fixtures";
import type { RequestSet } from "./lib/types";

const config = recordConfig();
const fixtures = await discoverFixtures(config);
const { entries, skipped } = buildCatalog(fixtures);
const ops = await loadOperations(OPENAPI_PATH);
attachCoverage(entries, ops, await scanWrappers(ACTIONS_DIR));

const set: RequestSet = { version: 1, recordedAt: new Date().toISOString(), fixtures, entries };
await mkdir(OUT_DIR, { recursive: true });
await writeFile(REQUEST_SET_PATH, JSON.stringify(set, null, 2));
await writeFile(new URL("coverage.md", OUT_DIR), renderCoverage(entries, ops, skipped));

const missingTokens = Object.keys(fixtures).some((k) => /^link\.\w+$/.test(k) && !fixtures[`${k}.token`]);
console.log(`${entries.length} entries recorded, ${Object.keys(skipped).length} skipped for missing fixtures`);
if (missingTokens) console.log("PARITY_BETTER_AUTH_SECRET unset: share links with a nonce token were skipped");
console.log(`set: ${fileURLToPath(REQUEST_SET_PATH)}\ncoverage: ${fileURLToPath(new URL("coverage.md", OUT_DIR))}`);
