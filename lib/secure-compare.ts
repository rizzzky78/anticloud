import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time string equality. Both sides are hashed first so inputs of
 * different lengths compare in the same time without leaking the length.
 */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** True when the request carries `Authorization: Bearer <secret>`. */
export function hasBearerSecret(request: Request, secret: string): boolean {
  return safeEqual(request.headers.get("authorization") ?? "", `Bearer ${secret}`);
}
