/**
 * Compare two captures of the same entry: status, error `code`, the security / content headers,
 * then the decoded body (JSON, action result, text, or a binary digest), after masking.
 */

import { COMPARED_HEADERS, isOpaqueKey, type MaskContext, maskString, normaliseHeader } from "./mask";
import type { AcceptedDiff, Capture, CapturedBody, Diff } from "./types";

/** More than this many body differences in one entry are summarised, not listed. */
const MAX_BODY_DIFFS = 25;

/** The `{code}` of an error: an HTTP error body, or a failed `ActionResult`. */
export function errorCode(body: CapturedBody): string | null {
  const value = body.type === "json" || body.type === "action" ? body.value : null;
  if (!value || typeof value !== "object") return null;
  const v = value as { code?: unknown; ok?: unknown; error?: { code?: unknown } };
  if (typeof v.code === "string") return v.code;
  if (v.ok === false && typeof v.error?.code === "string") return v.error.code;
  return null;
}

/**
 * Lists the TypeScript build reads without an ORDER BY, so their order was never a contract (Rust
 * sorts them): the tags of a search result, and the user search.
 */
const UNORDERED = [
  { entry: /^(search|list\.search)\b/, path: /\.tags$/ },
  { entry: /^users\.search#/, path: /^\$\.data$/ },
];

/** By `username` for users, by value for strings. */
function sorted(list: unknown[]): unknown[] {
  const key = (v: unknown) => (v && typeof v === "object" ? String((v as { username?: unknown }).username) : String(v));
  return [...list].sort((x, y) => key(x).localeCompare(key(y)));
}

function compareLists(a: unknown[], b: unknown[], path: string, ctx: MaskContext, out: Diff[], entry: string) {
  if (a.length !== b.length) {
    out.push({ entry, field: "body", path: `${path}.length`, a: a.length, b: b.length });
  }
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) compareValues(a[i], b[i], `${path}[${i}]`, ctx, out, entry);
}

function compareValues(a: unknown, b: unknown, path: string, ctx: MaskContext, out: Diff[], entry: string) {
  if (out.length >= MAX_BODY_DIFFS) return;
  if (a === b) return;
  if (typeof a === "string" && typeof b === "string") {
    if (maskString(a, ctx) !== maskString(b, ctx)) out.push({ entry, field: "body", path, a, b });
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (UNORDERED.some((u) => u.entry.test(entry) && u.path.test(path))) {
      compareLists(sorted(a), sorted(b), path, ctx, out, entry);
      return;
    }
    compareLists(a, b, path, ctx, out, entry);
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(ao), ...Object.keys(bo)])].sort();
    for (const key of keys) {
      const child = `${path}.${key}`;
      const inA = key in ao && ao[key] !== undefined;
      const inB = key in bo && bo[key] !== undefined;
      if (inA !== inB) {
        out.push({ entry, field: "body", path: child, a: inA ? ao[key] : "<absent>", b: inB ? bo[key] : "<absent>" });
        continue;
      }
      if (isOpaqueKey(key)) {
        /** Presence and null-ness are the contract; the value is per-run or secret. */
        if ((ao[key] === null) !== (bo[key] === null)) out.push({ entry, field: "body", path: child, a: ao[key], b: bo[key] });
        continue;
      }
      compareValues(ao[key], bo[key], child, ctx, out, entry);
    }
    return;
  }
  out.push({ entry, field: "body", path, a, b });
}

function compareBodies(a: CapturedBody, b: CapturedBody, ctx: MaskContext, entry: string): Diff[] {
  if (a.type !== b.type) return [{ entry, field: "body", path: "$<type>", a: a.type, b: b.type }];
  const out: Diff[] = [];
  switch (a.type) {
    case "json":
    case "action":
      compareValues(a.value, (b as typeof a).value, "$", ctx, out, entry);
      break;
    case "text": {
      const bv = (b as typeof a).value;
      if (isExposition(a.value) && isExposition(bv)) compareValues(metricShape(a.value), metricShape(bv), "$<metrics>", ctx, out, entry);
      else compareValues(a.value, bv, "$", ctx, out, entry);
      break;
    }
    case "binary": {
      const bb = b as typeof a;
      if (a.length !== bb.length) out.push({ entry, field: "body", path: "$<length>", a: a.length, b: bb.length });
      else if (a.sha256 !== bb.sha256) out.push({ entry, field: "body", path: "$<sha256>", a: a.sha256, b: bb.sha256 });
      break;
    }
    default:
      break;
  }
  return out;
}

/** A Prometheus text exposition (`/api/metrics`). */
function isExposition(text: string): boolean {
  return text.startsWith("# HELP") || text.startsWith("# TYPE");
}

/**
 * Metric names, types and label sets, without sample values: counters are live, and R8.4 diffs
 * the exposition "by name and type, not by value".
 */
function metricShape(text: string): string[] {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (l.startsWith("#") ? l.replace(/^(# HELP \S+).*$/, "$1") : l.replace(/\s+\S+(\s+\d+)?$/, "")));
  return [...new Set(lines)].sort();
}

/** Every difference between two captures of one entry. */
export function diffCaptures(a: Capture, b: Capture, ctx: MaskContext): Diff[] {
  const entry = a.entry;
  if (a.error || b.error) {
    /** The same failure twice is still an entry that compared nothing. */
    return [{ entry, field: "transport", a: a.error ?? null, b: b.error ?? null }];
  }
  const diffs: Diff[] = [];
  if (a.status !== b.status) diffs.push({ entry, field: "status", a: a.status, b: b.status });
  const codeA = errorCode(a.body);
  const codeB = errorCode(b.body);
  if (codeA !== codeB) diffs.push({ entry, field: "code", a: codeA, b: codeB });
  for (const name of COMPARED_HEADERS) {
    const ha = a.headers[name];
    const hb = b.headers[name];
    if (ha === undefined && hb === undefined) continue;
    const na = ha === undefined ? "<absent>" : normaliseHeader(name, ha, ctx);
    const nb = hb === undefined ? "<absent>" : normaliseHeader(name, hb, ctx);
    if (na !== nb) diffs.push({ entry, field: `header:${name}`, a: na, b: nb });
  }
  diffs.push(...compareBodies(a.body, b.body, ctx, entry));
  return diffs;
}

/** `*` = any run inside one segment, `**` = anything, `[*]` = any array index. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith("**", i)) {
      re += ".*";
      i++;
    } else if (glob.startsWith("[*]", i)) {
      re += "\\[\\d+\\]";
      i += 2;
    } else if (c === "*") {
      re += "[^.#\\[]*";
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/** Attach the first matching accepted-diffs rule to each diff. */
export function applyAccepted(diffs: Diff[], rules: AcceptedDiff[]): Diff[] {
  const compiled = rules.map((r) => ({
    rule: r,
    entry: globToRegExp(r.entry),
    field: globToRegExp(r.field),
    path: r.path ? globToRegExp(r.path) : null,
  }));
  return diffs.map((d) => {
    const hit = compiled.find(
      (c) =>
        c.entry.test(d.entry) &&
        c.field.test(d.field) &&
        (!c.path || c.path.test(d.path ?? "")) &&
        (!("a" in c.rule) || JSON.stringify(c.rule.a) === JSON.stringify(d.a)) &&
        (!("b" in c.rule) || JSON.stringify(c.rule.b) === JSON.stringify(d.b)),
    );
    return hit ? { ...d, accepted: { reason: hit.rule.reason, source: hit.rule.source } } : d;
  });
}
