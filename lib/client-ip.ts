/**
 * Trusted client address. `proxy.ts` resolves it once per request and writes
 * it to this header, overwriting anything the client sent, so rate limits and
 * audit entries never trust a spoofable left-most X-Forwarded-For value.
 */
export const CLIENT_IP_HEADER = "x-client-ip";

/**
 * The client address as seen by the nearest proxy: the LAST X-Forwarded-For
 * entry (Next.js fills the header from the socket when it is absent).
 * `proxy.ts` writes this into `CLIENT_IP_HEADER`; route handlers excluded from
 * the proxy matcher (streaming uploads) call it directly, because there a
 * client-sent `x-client-ip` is not overwritten and cannot be trusted.
 * ponytail: assumes at most one proxy hop (Cloudflare tunnel or none); a
 * multi-hop setup would need a configurable hop count.
 *
 * Rust migration (RUST_MIGRATION.md R2.4/R12): behind the Caddy gateway the
 * last hop becomes Caddy itself, so R12 switches this to the `X-Client-IP`
 * header Caddy always overwrites with its trusted `{client_ip}`. Unchanged
 * until then, because nothing routes through the gateway before R13.
 */
export function resolveClientIp(headers: Headers): string {
  const hops = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  return hops.at(-1) ?? "unknown";
}

/** `resolveClientIp` for an audit row: null instead of "unknown". */
export function auditIpFrom(headers: Headers): string | null {
  const ip = resolveClientIp(headers);
  return ip === "unknown" ? null : ip;
}

export function clientIpFrom(headers: Headers): string {
  return headers.get(CLIENT_IP_HEADER) || "unknown";
}

/** Client address of the current request (route handlers, actions, RSC). */
export async function getClientIp(): Promise<string> {
  const { headers } = await import("next/headers");
  return clientIpFrom(await headers());
}
