/**
 * Downloads the background-removal model into `public/models/`, where the app
 * serves it from its own origin (plan/phase-27). The browser loads it; the
 * server never does.
 *
 *   bun run fetch:models
 *
 * The revision and SHA-256 are pinned: a changed or damaged file fails here
 * instead of reaching users. An existing valid file is left alone.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_MODEL } from "../lib/image-tools/background-model";

const SOURCE = `https://huggingface.co/${BACKGROUND_MODEL.repo}/resolve/${BACKGROUND_MODEL.revision}/${BACKGROUND_MODEL.file}`;
const target = join(import.meta.dirname, "..", "public", BACKGROUND_MODEL.path);

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const existing = await readFile(target).catch(() => null);
if (existing && sha256(existing) === BACKGROUND_MODEL.sha256) {
  console.log(`Model already present: ${target}`);
  process.exit(0);
}

console.log(`Downloading ${SOURCE}`);
const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`Model download failed: HTTP ${response.status}`);
const bytes = new Uint8Array(await response.arrayBuffer());
const actual = sha256(bytes);
if (actual !== BACKGROUND_MODEL.sha256) {
  throw new Error(`Model checksum mismatch: expected ${BACKGROUND_MODEL.sha256}, got ${actual}`);
}

/** Written beside the target and renamed, so a stopped run leaves no partial model. */
await mkdir(dirname(target), { recursive: true });
const partial = `${target}.partial`;
try {
  await writeFile(partial, bytes);
  await rename(partial, target);
} finally {
  await rm(partial, { force: true });
}
console.log(`Saved ${target} (${(bytes.byteLength / 1e6).toFixed(1)} MB)`);
