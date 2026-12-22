/**
 * Next.js startup hook. `register` runs once per server instance before any
 * request is handled. Object storage is the Rust API's (it creates the bucket
 * at boot), so this only validates the web environment.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Fail fast: a missing or weak secret stops the server at boot instead of
  // surfacing on the first request (lib/env.ts throws on invalid config).
  await import("@/lib/env");
}

/**
 * Called by Next.js for every uncaught server error (RSC render, route
 * handler, server action, proxy). Feeds the `http_errors_total` metric.
 */
export async function onRequestError() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { redis } = await import("@/lib/redis");
    await redis.incr("metrics:http_errors_total");
  } catch {
    // Metrics must never break error handling.
  }
}
