/**
 * Trusted client address. `proxy.ts` resolves it once per request and writes
 * it to this header, overwriting anything the client sent, so rate limits and
 * audit entries never trust a spoofable left-most X-Forwarded-For value.
 */
export const CLIENT_IP_HEADER = "x-client-ip";

export function clientIpFrom(headers: Headers): string {
  return headers.get(CLIENT_IP_HEADER) || "unknown";
}

/** Client address of the current request (route handlers, actions, RSC). */
export async function getClientIp(): Promise<string> {
  const { headers } = await import("next/headers");
  return clientIpFrom(await headers());
}
