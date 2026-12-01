import { headers } from "next/headers";
import { appOrigins } from "@/lib/env";

/**
 * The configured origin (APP_URL or a TRUSTED_ORIGINS entry) the current
 * request arrived on, so links handed to the user work from the address they
 * are actually using. Unknown hosts fall back to APP_URL — the Host header is
 * never echoed back unvalidated.
 */
export async function getRequestOrigin(): Promise<string> {
  const h = await headers();
  const host = (h.get("x-forwarded-host")?.split(",")[0] ?? h.get("host"))?.trim().toLowerCase();
  return appOrigins.find((o) => new URL(o).host === host) ?? appOrigins[0];
}
