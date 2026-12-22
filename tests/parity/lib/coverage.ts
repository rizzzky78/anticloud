/**
 * Which Rust operations (backend/openapi.json) the request set exercises.
 *
 * - Raw HTTP entries match an operation by method and path template.
 * - Action entries cover what the R12 wrapper calls: `api.METHOD("/path")` inside the export,
 *   read from `actions/*.ts` of this checkout (the R12 build).
 *
 * ponytail: the wrapper scan is a regex over each `export const` block, so an `api` call made in
 * a helper outside the block is not attributed; the report lists such operations as uncovered,
 * which errs on the side of showing more.
 */

import { readdir, readFile } from "node:fs/promises";

import type { Entry } from "./types";

export interface Operation {
  id: string;
  method: string;
  path: string;
  tags: string[];
  pattern: RegExp;
}

export async function loadOperations(openapiPath: URL): Promise<Operation[]> {
  const doc = JSON.parse(await readFile(openapiPath, "utf8")) as {
    paths: Record<string, Record<string, { operationId?: string; tags?: string[] }>>;
  };
  const ops: Operation[] = [];
  for (const [path, methods] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      if (!op?.operationId) continue;
      const pattern = new RegExp(`^${path.replace(/[.+?^$()|\\]/g, "\\$&").replace(/\{[^}]+\}/g, "[^/]+")}$`);
      ops.push({ id: op.operationId, method: method.toUpperCase(), path, tags: op.tags ?? [], pattern });
    }
  }
  return ops;
}

/** `actions/<file>.ts#<export>` → `METHOD path` calls found in that export's block. */
export async function scanWrappers(actionsDir: URL): Promise<Map<string, { method: string; path: string }[]>> {
  const map = new Map<string, { method: string; path: string }[]>();
  for (const name of await readdir(actionsDir)) {
    if (!name.endsWith(".ts")) continue;
    const source = await readFile(new URL(name, actionsDir), "utf8");
    const starts = [...source.matchAll(/^export const (\w+)\s*=/gm)];
    starts.forEach((m, i) => {
      const block = source.slice(m.index, starts[i + 1]?.index ?? source.length);
      const calls = [...block.matchAll(/api\.(GET|POST|PUT|PATCH|DELETE)\(\s*"([^"]+)"/g)].map((c) => ({ method: c[1], path: c[2] }));
      map.set(`actions/${name}#${m[1]}`, calls);
    });
  }
  return map;
}

/** Fill `covers` on every entry. */
export function attachCoverage(entries: Entry[], ops: Operation[], wrappers: Map<string, { method: string; path: string }[]>) {
  const byTemplate = new Map(ops.map((o) => [`${o.method} ${o.path}`, o.id]));
  for (const entry of entries) {
    const r = entry.request;
    if (r.kind === "http") {
      const path = r.path.split("?")[0];
      const hit = ops.find((o) => o.method === r.method && o.pattern.test(path));
      entry.covers = hit ? [hit.id] : [];
    } else if (r.kind === "action") {
      entry.covers = (wrappers.get(r.action) ?? [])
        .map((c) => byTemplate.get(`${c.method} ${c.path}`))
        .filter((id): id is string => !!id);
    } else {
      entry.covers = [];
    }
  }
}

export function renderCoverage(entries: Entry[], ops: Operation[], skipped: Record<string, string>): string {
  const covered = new Set(entries.flatMap((e) => e.covers ?? []));
  const uncovered = ops.filter((o) => !covered.has(o.id));
  const roles = entries.reduce<Record<string, number>>((acc, e) => ({ ...acc, [e.role]: (acc[e.role] ?? 0) + 1 }), {});
  const kinds = entries.reduce<Record<string, number>>((acc, e) => ({ ...acc, [e.request.kind]: (acc[e.request.kind] ?? 0) + 1 }), {});
  return [
    "# Parity request-set coverage",
    "",
    `- Entries: ${entries.length} (${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(", ")})`,
    `- Per role: ${Object.entries(roles).map(([k, n]) => `${k} ${n}`).join(", ")}`,
    `- Rust operations: ${ops.length}, exercised: ${ops.length - uncovered.length}, not exercised: ${uncovered.length}`,
    "",
    "## Rust operations not exercised",
    "",
    "These have no pre-R12 HTTP or server-action counterpart reachable here (RSC page data, Rust-only",
    "health/ops routes), or the wrapper calls them from a helper. Check each one is intended.",
    "",
    "| operationId | Method | Path | Tags |",
    "|---|---|---|---|",
    ...uncovered.map((o) => `| ${o.id} | ${o.method} | ${o.path} | ${o.tags.join(", ")} |`),
    "",
    "## Entries skipped for a missing fixture",
    "",
    ...(Object.keys(skipped).length ? Object.entries(skipped).map(([id, key]) => `- \`${id}\`: no \`${key}\` in the snapshot`) : ["none"]),
    "",
  ].join("\n");
}
