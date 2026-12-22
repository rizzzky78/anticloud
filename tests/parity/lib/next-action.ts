/**
 * Calling Next.js server actions over HTTP the way the browser does, and decoding the reply.
 *
 * - Ids come from the build's `.next/server/server-reference-manifest.json`, whose entries carry
 *   `filename` and `exportedName` (Next 16); ids are build-specific, so each target has its own.
 * - The request is `POST <page path>` with `Next-Action: <id>`, `Accept: text/x-component` and
 *   the arguments as React's `encodeReply` writes plain JSON (strings starting with `$` escaped).
 * - The reply is an RSC (flight) stream: rows `<hex id>:<json>`, or `<hex id>:T<hex len>,<text>`;
 *   row 0 is `{ a: "$@1", … }` and row 1 the action's return value (the `ActionResult`).
 *
 * ponytail: the decoder handles what `safeAction` results contain (JSON, `$D` dates, `$undefined`,
 * `$n` bigints, row references). Maps, Sets, FormData and streams decode to a `<$X>` marker; add
 * them if an action ever returns one.
 */

import { readFile } from "node:fs/promises";

export interface ActionRef {
  id: string;
  /** Page path to post to (any page whose bundle includes the action). */
  path: string;
}

interface ManifestEntry {
  workers?: Record<string, { filename?: string; exportedName?: string } | unknown>;
  filename?: string;
  exportedName?: string;
}

/** `app/(app)/admin/users/page` → `/admin/users`; dynamic segments get a placeholder. */
export function workerToPath(worker: string): string {
  const segments = worker
    .replace(/^app/, "")
    .replace(/\/page$/, "")
    .split("/")
    .filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@"))
    .map((s) => (s.startsWith("[") ? "parity" : s));
  return `/${segments.join("/")}`;
}

/** Static pages first, then the shortest path: the least likely to depend on route params. */
function pickWorker(workers: string[]): string {
  const sorted = [...workers].sort((a, b) => {
    const dyn = Number(a.includes("[")) - Number(b.includes("["));
    return dyn || a.length - b.length || a.localeCompare(b);
  });
  return sorted[0];
}

/** `actions/<file>.ts#<export>` → id and page path, from one build's manifest. */
export async function loadActionManifest(path: string): Promise<Map<string, ActionRef>> {
  const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, Record<string, ManifestEntry>>;
  const map = new Map<string, ActionRef>();
  for (const section of [raw.node ?? {}, raw.edge ?? {}]) {
    for (const [id, entry] of Object.entries(section)) {
      const workers = Object.keys(entry.workers ?? {});
      const fromWorker = Object.values(entry.workers ?? {}).find(
        (w): w is { filename: string; exportedName: string } =>
          !!w && typeof w === "object" && "filename" in w && "exportedName" in w,
      );
      const filename = entry.filename ?? fromWorker?.filename;
      const exportedName = entry.exportedName ?? fromWorker?.exportedName;
      if (!filename || !exportedName || workers.length === 0) continue;
      /** Webpack writes `actions/x.ts`; other builds may prefix `[project]/` or an absolute path. */
      const key = `${filename.replace(/\\/g, "/").replace(/^.*?(?=actions\/)/, "")}#${exportedName}`;
      if (!map.has(key)) map.set(key, { id, path: workerToPath(pickWorker(workers)) });
    }
  }
  if (map.size === 0) {
    throw new Error(`${path}: no action carries filename/exportedName; is this a Next 16 production build manifest?`);
  }
  return map;
}

/** React `encodeReply` for plain JSON values. */
export function encodeReply(args: unknown[]): string {
  const escape = (v: unknown): unknown => {
    if (typeof v === "string") return v.startsWith("$") ? `$${v}` : v;
    if (v === undefined) return "$undefined";
    if (Array.isArray(v)) return v.map(escape);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, escape(x)]));
    }
    return v;
  };
  return JSON.stringify(escape(args));
}

/** Split a flight payload into rows (text rows are length-prefixed in bytes and may hold newlines). */
export function flightRows(payload: Uint8Array): Map<string, { json?: string; text?: string }> {
  const rows = new Map<string, { json?: string; text?: string }>();
  const decoder = new TextDecoder();
  let i = 0;
  while (i < payload.length) {
    const colon = payload.indexOf(0x3a, i);
    if (colon < 0) break;
    const id = decoder.decode(payload.subarray(i, colon));
    i = colon + 1;
    if (payload[i] === 0x54) {
      const comma = payload.indexOf(0x2c, i);
      const len = Number.parseInt(decoder.decode(payload.subarray(i + 1, comma)), 16);
      rows.set(id, { text: decoder.decode(payload.subarray(comma + 1, comma + 1 + len)) });
      i = comma + 1 + len;
      continue;
    }
    let end = payload.indexOf(0x0a, i);
    if (end < 0) end = payload.length;
    rows.set(id, { json: decoder.decode(payload.subarray(i, end)) });
    i = end + 1;
  }
  return rows;
}

/** The action's return value from a flight payload. Error rows (`E{…}`) decode to `{ $error }`. */
export function decodeActionResult(payload: Uint8Array): unknown {
  const rows = flightRows(payload);
  const seen = new Set<string>();
  const row = (id: string): unknown => {
    const r = rows.get(id);
    if (!r) return `<missing row ${id}>`;
    if (r.text !== undefined) return r.text;
    if (seen.has(id)) return `<cycle ${id}>`;
    seen.add(id);
    const json = r.json ?? "";
    if (json.startsWith("E")) return { $error: JSON.parse(json.slice(1)) };
    const value = revive(JSON.parse(json));
    seen.delete(id);
    return value;
  };
  const revive = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (!v.startsWith("$")) return v;
      if (v.startsWith("$$")) return v.slice(1);
      if (v === "$undefined") return undefined;
      if (v.startsWith("$D")) return v.slice(2);
      if (v.startsWith("$n")) return v.slice(2);
      if (v === "$NaN" || v === "$Infinity" || v === "$-Infinity" || v === "$-0") return v.slice(1);
      if (v.startsWith("$@")) return row(v.slice(2));
      if (/^\$[0-9a-f]+$/.test(v)) return row(v.slice(1));
      return `<${v.slice(0, 2)}>`;
    }
    if (Array.isArray(v)) return v.map(revive);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .map(([k, x]) => [k, revive(x)] as const)
          .filter(([, x]) => x !== undefined),
      );
    }
    return v;
  };
  const root = row("0");
  if (root && typeof root === "object" && "a" in root) return (root as { a: unknown }).a;
  return root;
}
