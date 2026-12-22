/**
 * Cutover smoke test (RUST_MIGRATION.md R13 §2 step 8): the scripted five-minute check run
 * right after the release, and again after a rollback rehearsal.
 *
 * Steps, in order; the first failure stops the run with exit code 1:
 *   1. GET  /readyz on the Rust API                          → 200
 *   2. POST /api/auth/sign-in/username (Better-Auth)         → session cookie
 *   3. GET  /api/files?view=folder&folderPath=/              → 200 page
 *   4. POST /api/files/upload, 10 MiB of random bytes        → 201
 *   5. GET  /api/files/:id with Range: bytes=0-1023          → 206, the same 1 KiB
 *   6. POST /api/v1/share-links (file link), open its landing → 200 with content
 *   7. GET  /api/notifications/stream (SSE) stays open while…
 *   8. POST /api/files/bulk-download (async job) → job COMPLETED → ZIP download 200,
 *      and the SSE stream receives the job's notification
 *   9. GET  /api/metrics with the CRON_SECRET bearer         → 200 Prometheus text
 * Afterwards the share link is revoked and the smoke file deleted permanently (best effort).
 *
 * Configuration comes from the environment only; nothing is hard-coded:
 *   SMOKE_BASE_URL      public origin served by the gateway, e.g. https://cloud.example.com
 *   SMOKE_API_URL       base URL that reaches anticloud-api directly, for /readyz. The gateway
 *                       routes only /api/* to Rust, so /readyz is not reachable through it; run
 *                       the script on the compose network (http://anticloud-api:8080) or set
 *                       this to any address that reaches the API. Default: SMOKE_BASE_URL.
 *   SMOKE_USERNAME      a dedicated smoke account WITHOUT two-factor authentication
 *   SMOKE_PASSWORD      its password
 *   SMOKE_CRON_SECRET   the deployment's CRON_SECRET (falls back to CRON_SECRET)
 *   SMOKE_TIMEOUT_MS    how long to wait for the job and the notification (default 120000)
 *
 * Usage: bun scripts/cutover-smoke.ts
 */

/** A module, so its top-level names do not clash with the DOM globals (`origin`). */
export {};

const UPLOAD_BYTES = 10 * 1024 * 1024;
const RANGE_BYTES = 1024;
/** The bulk-download route streams up to 50 files synchronously; more becomes a job. */
const ASYNC_BULK_IDS = 51;
const POLL_MS = 1000;

/** A required environment variable, or exit with a clear message. */
function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? (fallback ? process.env[fallback] : undefined);
  if (!value) {
    console.error(`[smoke] ${name} must be set${fallback ? ` (or ${fallback})` : ""}`);
    process.exit(2);
  }
  return value;
}

const baseUrl = new URL(required("SMOKE_BASE_URL"));
const apiUrl = new URL(process.env.SMOKE_API_URL ?? baseUrl.href);
const username = required("SMOKE_USERNAME");
const password = required("SMOKE_PASSWORD");
const cronSecret = required("SMOKE_CRON_SECRET", "CRON_SECRET");
const timeoutMs = Number(process.env.SMOKE_TIMEOUT_MS ?? 120_000);
const origin = baseUrl.origin;

/** Cookies collected from Set-Cookie headers, sent back on every request. */
const jar = new Map<string, string>();

function remember(response: Response): void {
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

/** A same-origin request as the app's own pages send it (Origin passes both CSRF checks). */
async function request(path: string, init: RequestInit = {}, base: URL = baseUrl): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("origin", origin);
  headers.set("sec-fetch-site", "same-origin");
  if (jar.size > 0) {
    headers.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
  }
  const response = await fetch(new URL(path, base), { ...init, headers, redirect: "manual" });
  remember(response);
  return response;
}

/** Throw with the response body when the status is not the expected one. */
async function expectStatus(response: Response, status: number, what: string): Promise<void> {
  if (response.status !== status) {
    const body = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`${what}: expected HTTP ${status}, got ${response.status} ${body}`);
  }
}

async function json<T>(response: Response, status: number, what: string): Promise<T> {
  await expectStatus(response, status, what);
  return (await response.json()) as T;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run one named step, printing its duration. */
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const result = await run();
  console.log(`[smoke] ok   ${name} (${Math.round(performance.now() - started)} ms)`);
  return result;
}

function randomBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  /** getRandomValues fills at most 64 KiB per call. */
  for (let offset = 0; offset < size; offset += 65_536) {
    crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65_536, size)));
  }
  return bytes;
}

/**
 * Open the SSE stream and resolve once a `notification` event arrives. The stream's first
 * frame is `event: ready`, awaited before the returned promise starts racing the job.
 */
async function listenForNotification(signal: AbortSignal): Promise<{ ready: Promise<void>; notified: Promise<string> }> {
  const response = await request("/api/notifications/stream", {
    headers: { accept: "text/event-stream" },
    signal,
  });
  await expectStatus(response, 200, "notification stream");
  if (!response.body) throw new Error("notification stream: no body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  const notified = (async () => {
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("notification stream closed before a notification arrived");
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: ?(.*)$/m.exec(frame)?.[1];
        const data = /^data: ?(.*)$/m.exec(frame)?.[1] ?? "";
        if (event === "ready") markReady();
        if (event === "notification") return data;
      }
    }
  })();
  /** Handled by the caller; this only keeps an early abort from becoming an unhandled rejection. */
  notified.catch(() => {});
  return { ready, notified };
}

type JobView = { id: string; status: string; error?: string | null };

async function waitForJob(jobId: string): Promise<JobView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await json<JobView>(await request(`/api/v1/jobs/${jobId}`), 200, "job status");
    if (job.status === "COMPLETED") return job;
    if (job.status === "FAILED" || job.status === "DEAD_LETTER") {
      throw new Error(`bulk archive job ${job.status}: ${job.error ?? "no error"}`);
    }
    if (Date.now() > deadline) throw new Error(`bulk archive job still ${job.status} after ${timeoutMs} ms`);
    await sleep(POLL_MS);
  }
}

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  return Promise.race([
    promise,
    sleep(timeoutMs).then(() => {
      throw new Error(`${what}: nothing after ${timeoutMs} ms`);
    }),
  ]);
}

async function main(): Promise<void> {
  let fileId: string | null = null;
  let shareLinkId: string | null = null;
  const sse = new AbortController();
  try {
    await step("readyz", async () => {
      await expectStatus(await request("/readyz", {}, apiUrl), 200, "readyz");
    });

    await step("sign in (Better-Auth)", async () => {
      const response = await request("/api/auth/sign-in/username", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const body = await json<{ twoFactorRedirect?: boolean }>(response, 200, "sign in");
      if (body.twoFactorRedirect) throw new Error("sign in: the smoke account has two-factor enabled");
      if (![...jar.keys()].some((name) => name.endsWith("better-auth.session_token"))) {
        throw new Error("sign in: no session cookie was set");
      }
    });

    await step("files list", async () => {
      const page = await json<{ buckets?: unknown[] }>(
        await request("/api/files?view=folder&folderPath=%2F"),
        200,
        "files list",
      );
      if (!Array.isArray(page.buckets)) throw new Error("files list: no buckets in the page");
    });

    const content = randomBytes(UPLOAD_BYTES);
    const name = `smoke-${new Date().toISOString().replace(/[:.]/g, "-")}.bin`;
    fileId = await step("upload 10 MiB", async () => {
      const uploaded = await json<{ id: string }>(
        await request("/api/files/upload", {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "x-display-name": encodeURIComponent(name),
            "x-folder-path": encodeURIComponent("/"),
          },
          body: content,
        }),
        201,
        "upload",
      );
      return uploaded.id;
    });
    const uploadedId = fileId;

    await step("ranged download", async () => {
      const response = await request(`/api/files/${uploadedId}`, {
        headers: { range: `bytes=0-${RANGE_BYTES - 1}` },
      });
      await expectStatus(response, 206, "ranged download");
      const range = response.headers.get("content-range") ?? "";
      if (!range.startsWith(`bytes 0-${RANGE_BYTES - 1}/${UPLOAD_BYTES}`)) {
        throw new Error(`ranged download: unexpected Content-Range "${range}"`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== RANGE_BYTES || bytes.some((b, i) => b !== content[i])) {
        throw new Error("ranged download: bytes differ from the upload");
      }
    });

    await step("share link open", async () => {
      const link = await json<{ id: string; url: string }>(
        await request("/api/v1/share-links", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "FILE", fileId: uploadedId }),
        }),
        200,
        "create share link",
      );
      shareLinkId = link.id;
      const token = new URL(link.url).pathname.split("/").filter(Boolean).pop();
      if (!token) throw new Error(`share link: no token in "${link.url}"`);
      /** Anonymous visitor: no session cookie. */
      const landing = await fetch(new URL(`/api/v1/public/share/${token}`, baseUrl), {
        headers: { origin },
      });
      const view = await json<{ content?: unknown; unavailable?: unknown }>(landing, 200, "share landing");
      if (view.unavailable || !view.content) {
        throw new Error(`share landing: link not open (${JSON.stringify(view).slice(0, 200)})`);
      }
    });

    const stream = await step("notification stream", () => listenForNotification(sse.signal));
    await withTimeout(stream.ready, "notification stream ready");

    const jobId = await step("bulk ZIP job queued", async () => {
      /**
       * One real file plus nonexistent ids: more than the synchronous limit makes the route
       * queue a BULK_ARCHIVE job; the missing ids appear as EXCLUDED in its manifest.
       */
      const fileIds = [uploadedId, ...Array.from({ length: ASYNC_BULK_IDS - 1 }, () => crypto.randomUUID())];
      const queued = await json<{ async?: boolean; jobId?: string }>(
        await request("/api/files/bulk-download", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ fileIds }),
        }),
        200,
        "bulk download",
      );
      if (!queued.async || !queued.jobId) throw new Error("bulk download: no async job was queued");
      return queued.jobId;
    });

    await step("bulk ZIP job completed", () => waitForJob(jobId));
    await step("bulk ZIP download", async () => {
      const response = await request(`/api/jobs/${jobId}/download`);
      await expectStatus(response, 200, "archive download");
      const zip = new Uint8Array(await response.arrayBuffer());
      if (zip[0] !== 0x50 || zip[1] !== 0x4b) throw new Error("archive download: not a ZIP file");
    });
    await step("SSE notification received", () => withTimeout(stream.notified, "SSE notification"));

    await step("metrics with bearer", async () => {
      const response = await fetch(new URL("/api/metrics", baseUrl), {
        headers: { authorization: `Bearer ${cronSecret}` },
      });
      await expectStatus(response, 200, "metrics");
      if (!(await response.text()).includes("# TYPE")) throw new Error("metrics: not Prometheus text");
    });

    console.log("[smoke] PASS");
  } finally {
    sse.abort();
    await cleanup(fileId, shareLinkId);
  }
}

/** Revoke the link and remove the smoke file; failures are reported, never fatal. */
async function cleanup(fileId: string | null, shareLinkId: string | null): Promise<void> {
  const attempts: [string, string, string][] = [];
  if (shareLinkId) attempts.push(["revoke share link", "DELETE", `/api/v1/share-links/${shareLinkId}`]);
  if (fileId) {
    attempts.push(["trash smoke file", "DELETE", `/api/v1/files/${fileId}`]);
    attempts.push(["delete smoke file", "DELETE", `/api/v1/files/${fileId}/permanent`]);
  }
  for (const [what, method, path] of attempts) {
    const response = await request(path, { method }).catch(() => null);
    if (!response?.ok) console.warn(`[smoke] cleanup: ${what} failed (${response?.status ?? "no response"})`);
  }
}

/** Exit explicitly: the unused timeout timers would keep the process alive after PASS. */
main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`[smoke] FAIL ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
