/**
 * Offline check of the harness logic itself (no servers, no database):
 *
 *   bun tests/parity/self-test.ts
 *
 * Covers flight decoding, encodeReply, page paths from manifest workers, masking, the diff rules
 * and accepted-rule matching. The live self-check is `replay.ts --self-check` (R13.1 acceptance).
 */

import assert from "node:assert/strict";

import { applyAccepted, diffCaptures, globToRegExp } from "./lib/diff";
import { maskString, normaliseHeader } from "./lib/mask";
import { decodeActionResult, encodeReply, workerToPath } from "./lib/next-action";
import type { Capture } from "./lib/types";

const enc = (s: string) => new TextEncoder().encode(s);

/** Flight: root row references row 1; dates, undefined, escapes, text rows, nested refs. */
{
  const text = "multi\nline";
  const payload =
    `0:{"a":"$@1","f":"","b":"build"}\n` +
    `1:{"ok":true,"data":{"at":"$D2026-01-02T03:04:05.000Z","gone":"$undefined","dollar":"$$5","big":"$n12","note":"$2"}}\n` +
    `2:T${Buffer.byteLength(text).toString(16)},${text}`;
  assert.deepEqual(decodeActionResult(enc(payload)), {
    ok: true,
    data: { at: "2026-01-02T03:04:05.000Z", dollar: "$5", big: "12", note: text },
  });
}
assert.equal(encodeReply([{ a: "$x", b: undefined, c: [1, "y"] }]), '[{"a":"$$x","b":"$undefined","c":[1,"y"]}]');
assert.equal(workerToPath("app/(app)/admin/users/page"), "/admin/users");
assert.equal(workerToPath("app/s/[token]/page"), "/s/parity");
assert.equal(workerToPath("app/page"), "/");

/** Masking: ids, fresh timestamps, tokens, origins; old timestamps compared as instants. */
const ctx = { origins: ["http://a.test", "http://b.test"], windowStart: Date.parse("2026-06-01T00:00:00Z"), windowEnd: Date.parse("2026-06-01T01:00:00Z") };
assert.equal(maskString("http://a.test/s/abcdefghijklmnopqrstuv", ctx), maskString("http://b.test/s/ZYXWVUTSRQPONMLKJIHGFE", ctx));
assert.equal(maskString("2026-06-01T00:30:00.000Z", ctx), "<ts>");
assert.equal(maskString("2020-01-01T00:00:00Z", ctx), maskString("2020-01-01T00:00:00.000Z", ctx));
assert.notEqual(maskString("2020-01-01T00:00:00Z", ctx), maskString("2020-01-02T00:00:00Z", ctx));
assert.equal(maskString("ckx1y2z3a4b5c6d7e8f9g0h1i", ctx), maskString("tz4a98xxat96iws9zmbtvrhs", ctx));
assert.equal(
  normaliseHeader("set-cookie", ["ac_share_1=abc; Path=/; HttpOnly; Max-Age=60; Expires=Wed, 01 Jan 2099 00:00:00 GMT"], ctx),
  normaliseHeader("set-cookie", ["ac_share_1=xyz; HttpOnly; Path=/; Max-Age=60"], ctx),
);
assert.equal(normaliseHeader("content-type", "text/plain; charset=UTF-8", ctx), normaliseHeader("content-type", "text/plain;charset=utf-8", ctx));

/** Diffs: identical captures → none; status, code, header and body paths are reported. */
const base: Capture = {
  entry: "x#viewer",
  status: 200,
  headers: { "content-type": "application/json", "x-content-type-options": "nosniff" },
  body: { type: "action", value: { ok: true, data: [{ id: "ckx1y2z3a4b5c6d7e8f9g0h1i", name: "A", email: "a@x" }] } },
};
assert.deepEqual(diffCaptures(base, structuredClone(base), ctx), []);
const other: Capture = {
  ...structuredClone(base),
  status: 403,
  headers: { "content-type": "application/json" },
  body: { type: "action", value: { ok: false, error: { code: "FORBIDDEN", message: "No" } } },
};
const fields = diffCaptures(base, other, ctx).map((d) => d.field);
assert.ok(fields.includes("status") && fields.includes("code") && fields.includes("header:x-content-type-options") && fields.includes("body"));
const minimised: Capture = {
  ...structuredClone(base),
  body: { type: "action", value: { ok: true, data: [{ id: "tz4a98xxat96iws9zmbtvrhs", name: "A" }] } },
};
const searchDiffs = diffCaptures(base, minimised, ctx);
assert.deepEqual(searchDiffs.map((d) => d.path), ["$.data[0].email"]);
assert.ok(
  applyAccepted(searchDiffs, [{ entry: "x**", field: "body", path: "$.data[*].email", reason: "r", source: "s" }])[0].accepted,
);
assert.ok(!applyAccepted(searchDiffs, [{ entry: "y**", field: "body", reason: "r", source: "s" }])[0].accepted);
assert.ok(
  !applyAccepted([{ entry: "e#anon", field: "code", a: "UNAUTHORIZED", b: "FORBIDDEN" }], [
    { entry: "**", field: "code", a: "UNAUTHORIZED", b: "BAD_REQUEST", reason: "r", source: "s" },
  ])[0].accepted,
);

/** Globs. */
assert.ok(globToRegExp("share-links.*#*").test("share-links.create#viewer"));
assert.ok(!globToRegExp("share-links.*").test("share-links.create.file#viewer"));
assert.ok(globToRegExp("$.data[*].email").test("$.data[12].email"));

/** Metrics are compared by shape. */
const m1 = "# HELP http_requests_total Requests\n# TYPE http_requests_total counter\nhttp_requests_total{route=\"api\"} 5\n";
const m2 = "# HELP http_requests_total Requests\n# TYPE http_requests_total counter\nhttp_requests_total{route=\"api\"} 9\n";
assert.deepEqual(diffCaptures({ ...base, body: { type: "text", value: m1 } }, { ...base, body: { type: "text", value: m2 } }, ctx), []);

console.log("parity self-test: ok");
