/**
 * Replay the recorded request set against two targets and report every difference (gate G4).
 *
 *   bun tests/parity/replay.ts                 # A = pre-R12 TS build, B = Rust stack
 *   bun tests/parity/replay.ts --self-check    # A and B are two identical deployments: 0 diffs
 *   bun tests/parity/replay.ts --only "share-links.**"
 *
 * Each entry runs on A, then on B, before the next one, so both targets see the same sequence
 * (mutations included) at nearly the same time. Exit code 1 when a diff is unexplained (with
 * `--self-check`: when there is any diff, accepted-diffs.json is not consulted).
 */

import { fileURLToPath } from "node:url";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import { Target } from "./lib/client";
import { ACCEPTED_DIFFS_PATH, OUT_DIR, REQUEST_SET_PATH, replayConfig } from "./lib/config";
import { applyAccepted, diffCaptures, globToRegExp } from "./lib/diff";
import type { AcceptedDiff, Capture, Diff, RequestSet } from "./lib/types";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const selfCheck = process.argv.includes("--self-check");
const only = arg("--only");
const setPath = arg("--set") ?? REQUEST_SET_PATH;

const config = replayConfig();
const set = JSON.parse(await readFile(setPath, "utf8")) as RequestSet;
const accepted = selfCheck
  ? []
  : (JSON.parse(await readFile(ACCEPTED_DIFFS_PATH, "utf8")) as { rules: AcceptedDiff[] }).rules;
const filter = only ? globToRegExp(only) : null;
const entries = set.entries.filter((e) => !filter || filter.test(e.id));

const a = await Target.open(config.a, config);
const b = await Target.open(config.b, config);
await a.signInAll();
await b.signInAll();

const windowStart = Date.now();
const captures: { a: Capture; b: Capture }[] = [];
for (const [i, entry] of entries.entries()) {
  const ca = await a.send(entry);
  const cb = await b.send(entry);
  captures.push({ a: ca, b: cb });
  if ((i + 1) % 25 === 0) console.log(`  ${i + 1}/${entries.length}`);
  if (config.delayMs) await new Promise((resolve) => setTimeout(resolve, config.delayMs));
}
const windowEnd = Date.now();

const ctx = { origins: [...config.a.origins, ...config.b.origins], windowStart, windowEnd };
const diffs: Diff[] = applyAccepted(
  captures.flatMap(({ a: ca, b: cb }) => diffCaptures(ca, cb, ctx)),
  accepted,
);
const unexplained = diffs.filter((d) => !d.accepted);
const failing = selfCheck ? diffs : unexplained;
const usedRules = new Set(diffs.flatMap((d) => (d.accepted ? [d.accepted.reason] : [])));
const unusedRules = accepted.filter((r) => !usedRules.has(r.reason));

await mkdir(OUT_DIR, { recursive: true });
await writeFile(new URL("captures-a.json", OUT_DIR), JSON.stringify(captures.map((c) => c.a), null, 2));
await writeFile(new URL("captures-b.json", OUT_DIR), JSON.stringify(captures.map((c) => c.b), null, 2));
await writeFile(new URL("report.json", OUT_DIR), JSON.stringify({ selfCheck, entries: entries.length, diffs, unusedRules }, null, 2));
await writeFile(new URL("report.md", OUT_DIR), renderReport());

console.log(
  `${entries.length} entries, ${diffs.length} diffs (${diffs.length - unexplained.length} accepted, ${unexplained.length} unexplained)` +
    (selfCheck ? " [self-check: every diff fails]" : ""),
);
console.log(`report: ${fileURLToPath(new URL("report.md", OUT_DIR))}`);
process.exit(failing.length === 0 ? 0 : 1);

function cell(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  const short = (s ?? "undefined").length > 160 ? `${(s ?? "").slice(0, 157)}…` : (s ?? "undefined");
  return `\`${short.replace(/`/g, "'").replace(/\|/g, "\\|")}\``;
}

function renderReport(): string {
  const lines = [
    `# Parity report (${selfCheck ? "self-check" : "TS vs Rust"})`,
    "",
    `- Recorded: ${set.recordedAt}; replayed ${new Date(windowStart).toISOString()} → ${new Date(windowEnd).toISOString()}`,
    `- A: ${config.a.baseUrl} · B: ${config.b.baseUrl}`,
    `- Entries: ${entries.length} · diffs: ${diffs.length} · accepted: ${diffs.length - unexplained.length} · **unexplained: ${unexplained.length}**`,
    config.cronSecret ? "" : "- PARITY_CRON_SECRET unset: the authorised metrics/cron entries ran with a wrong bearer on both sides.",
    "",
    "## Unexplained",
    "",
    "| Entry | Field | Path | A | B |",
    "|---|---|---|---|---|",
    ...unexplained.map((d) => `| ${d.entry} | ${d.field} | ${d.path ?? ""} | ${cell(d.a)} | ${cell(d.b)} |`),
    "",
    "## Accepted",
    "",
    "| Entry | Field | Path | A | B | Reason | Source |",
    "|---|---|---|---|---|---|---|",
    ...diffs
      .filter((d) => d.accepted)
      .map((d) => `| ${d.entry} | ${d.field} | ${d.path ?? ""} | ${cell(d.a)} | ${cell(d.b)} | ${d.accepted?.reason} | ${d.accepted?.source} |`),
    "",
    "## Accepted rules that matched nothing",
    "",
    ...(unusedRules.length ? unusedRules.map((r) => `- \`${r.entry}\` ${r.field} ${r.path ?? ""}: ${r.reason}`) : ["none"]),
    "",
  ];
  return lines.join("\n");
}
