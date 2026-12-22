/**
 * Masking rules. They are applied to both sides of a comparison only after the raw values
 * differ, so a masked span hides a difference only where both sides hold the same kind of
 * value (two ids, two fresh timestamps, two tokens). Everything else is compared exactly.
 *
 * ponytail: id masking is by shape, so "returned the wrong existing file" is caught by the other
 * fields of the row (names, sizes), not by the id itself. Pre-existing timestamps are compared
 * exactly (as instants); only timestamps inside the replay window are masked.
 */

export interface MaskContext {
  /** Origins of both targets, replaced by `<origin>`. */
  origins: string[];
  /** Replay window, epoch ms: timestamps inside it were written by the run itself. */
  windowStart: number;
  windowEnd: number;
}

/** Keys whose values are secrets, storage keys or per-run tokens: compared by presence only. */
const OPAQUE_KEY = /^(token|tokenNonce|permanentUrlToken|requestId|nonce|digest|etag|key|[a-z]+Key)$/;

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** cuid1 (Prisma, `c` + 24), cuid2 (Rust, 24 starting with a letter), Better-Auth (32). */
const CUID1 = /\bc[a-z0-9]{24}\b/g;
const CUID2 = /\b[a-z][a-z0-9]{23}\b/g;
const BA_ID = /\b[A-Za-z0-9]{32}\b/g;
/** URL tokens of share links and permanent file links. */
const SHARE_TOKEN = /\/(s|p)\/[A-Za-z0-9_-]{16,}/g;
const CSP_NONCE = /'nonce-[^']+'/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Canonical ISO instant, or `<ts>` when it falls inside the replay window. */
function maskTimestamp(match: string, ctx: MaskContext): string {
  const ms = Date.parse(match);
  if (Number.isNaN(ms)) return match;
  /** One minute of slack either side covers clock skew between the two hosts. */
  if (ms >= ctx.windowStart - 60_000 && ms <= ctx.windowEnd + 60_000) return "<ts>";
  return new Date(ms).toISOString();
}

/** Apply every string-level mask. */
export function maskString(value: string, ctx: MaskContext): string {
  let s = value;
  for (const origin of ctx.origins) s = s.replace(new RegExp(escapeRegExp(origin), "g"), "<origin>");
  return s
    .replace(ISO, (m) => maskTimestamp(m, ctx))
    .replace(SHARE_TOKEN, (_m, kind: string) => `/${kind}/<token>`)
    .replace(UUID, "<id>")
    .replace(CUID1, "<id>")
    .replace(CUID2, "<id>")
    .replace(BA_ID, "<id>")
    .replace(CSP_NONCE, "'nonce-<n>'");
}

/** Whether a value under `key` is compared by presence only. */
export function isOpaqueKey(key: string): boolean {
  return OPAQUE_KEY.test(key);
}

/** Headers compared between targets (security and content semantics). */
export const COMPARED_HEADERS = [
  "content-type",
  "content-disposition",
  "content-range",
  "accept-ranges",
  "cache-control",
  "x-content-type-options",
  "content-security-policy",
  "referrer-policy",
  "x-robots-tag",
  "x-frame-options",
  "cross-origin-resource-policy",
  "cross-origin-opener-policy",
  "strict-transport-security",
  "permissions-policy",
  "location",
  "retry-after",
  "www-authenticate",
  "set-cookie",
] as const;

/** Normalise one compared header value for comparison. */
export function normaliseHeader(name: string, value: string | string[], ctx: MaskContext): string {
  if (name === "set-cookie") {
    const lines = Array.isArray(value) ? value : [value];
    return lines.map(normaliseCookie).sort().join(" | ");
  }
  const joined = Array.isArray(value) ? value.join(", ") : value;
  if (name === "content-type") return joined.toLowerCase().replace(/\s+/g, "");
  /** Seconds left in a throttle window depend on timing; only its presence is the contract. */
  if (name === "retry-after") return "<seconds>";
  if (name === "cache-control" || name === "permissions-policy") {
    return joined
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .sort()
      .join(", ");
  }
  return maskString(joined, ctx);
}

/** `name=<value>; attrs…` with the value masked, attributes lower-cased and sorted, dates dropped. */
function normaliseCookie(line: string): string {
  const [pair, ...attrs] = line.split(";");
  const name = pair.split("=")[0].trim();
  const kept = attrs
    .map((a) => a.trim())
    .filter((a) => a && !/^expires=/i.test(a))
    .map((a) => a.toLowerCase())
    .sort();
  return [`${name}=<value>`, ...kept].join("; ");
}
