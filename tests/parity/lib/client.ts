/**
 * One replay target: its signed-in cookie jars per role, the values saved by earlier entries,
 * and sending one entry to capture status, headers and the decoded body.
 */

import { createHash } from "node:crypto";

import type { ReplayConfig, TargetConfig } from "./config";
import { type ActionRef, decodeActionResult, encodeReply, loadActionManifest } from "./next-action";
import { type Capture, type CapturedBody, type Entry, ROLE_USERNAMES, type RoleKey } from "./types";

/** Cookies by name, updated from every response the role receives. */
class CookieJar {
  private cookies = new Map<string, string>();

  absorb(lines: string[]) {
    for (const line of lines) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => {
        const [k, v = ""] = a.trim().split("=");
        if (k.toLowerCase() === "max-age") return Number(v) <= 0;
        if (k.toLowerCase() === "expires") return Date.parse(v) < Date.now();
        return false;
      });
      if (expired || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string | null {
    if (this.cookies.size === 0) return null;
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

export class Target {
  readonly saved = new Map<string, string>();
  private jars = new Map<RoleKey, CookieJar>();
  private signIns = 0;

  private constructor(
    readonly config: TargetConfig,
    private readonly replay: ReplayConfig,
    private readonly actions: Map<string, ActionRef>,
  ) {}

  static async open(config: TargetConfig, replay: ReplayConfig): Promise<Target> {
    return new Target(config, replay, await loadActionManifest(config.manifestPath));
  }

  /** Sign every seeded role in; a failure here aborts the run (the set would be meaningless). */
  async signInAll(): Promise<void> {
    this.jars.set("anon", new CookieJar());
    for (const [role, username] of Object.entries(ROLE_USERNAMES) as [RoleKey, string][]) {
      const jar = new CookieJar();
      const res = await this.signIn(username, this.replay.password, jar);
      if (res.status !== 200 || !jar.header()) {
        throw new Error(`${this.config.name}: sign-in as ${username} (${role}) answered ${res.status}`);
      }
      this.jars.set(role, jar);
    }
  }

  /**
   * Better-Auth allows 5 sign-ins per minute and address, fewer than one run makes, so each one
   * comes from its own documentation address (RFC 5737). Both deployments read the last hop.
   */
  private async signIn(username: string, password: string, jar: CookieJar): Promise<Response> {
    this.signIns += 1;
    const res = await fetch(`${this.config.baseUrl}/api/auth/sign-in/username`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: new URL(this.config.baseUrl).origin,
        "x-forwarded-for": `203.0.113.${this.signIns}`,
      },
      body: JSON.stringify({ username, password }),
      redirect: "manual",
      signal: AbortSignal.timeout(this.replay.timeoutMs),
    });
    jar.absorb(res.headers.getSetCookie());
    return res;
  }

  /** Replace `{{saved.x}}` and `{{secret.cronSecret}}` in every string of a value. */
  private resolve<T>(value: T): T {
    const sub = (s: string) =>
      s
        .replace(/\{\{saved\.([\w.-]+)\}\}/g, (_m, k: string) => this.saved.get(k) ?? `<unsaved:${k}>`)
        .replace(/\{\{secret\.cronSecret\}\}/g, () => this.replay.cronSecret ?? "<unset>");
    const walk = (v: unknown): unknown => {
      if (typeof v === "string") return sub(v);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") {
        return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
      }
      return v;
    };
    return walk(value) as T;
  }

  /** Send one entry and capture the response; transport errors become `error`. */
  async send(entry: Entry): Promise<Capture> {
    const jar = this.jars.get(entry.role) ?? new CookieJar();
    const origin = new URL(this.config.baseUrl).origin;
    const request = this.resolve(entry.request);
    try {
      let res: Response;
      let postedTo: string | undefined;
      let stream = false;
      if (request.kind === "signin") {
        const password = request.password === true ? this.replay.password : request.password;
        res = await this.signIn(request.username, password, new CookieJar());
      } else if (request.kind === "action") {
        const ref = this.actions.get(request.action);
        if (!ref) return { entry: entry.id, status: 0, headers: {}, body: { type: "empty" }, error: `action ${request.action} is not in this build's manifest` };
        postedTo = ref.path;
        res = await fetch(`${this.config.baseUrl}${ref.path}`, {
          method: "POST",
          headers: this.headers(jar, origin, {
            "next-action": ref.id,
            accept: "text/x-component",
            "content-type": "text/plain;charset=UTF-8",
          }),
          body: encodeReply(request.args),
          redirect: "manual",
          signal: AbortSignal.timeout(this.replay.timeoutMs),
        });
      } else {
        const url = new URL(`${this.config.baseUrl}${request.path}`);
        for (const [k, v] of Object.entries(request.query ?? {})) url.searchParams.set(k, v);
        const extra: Record<string, string> = { ...(request.headers ?? {}) };
        let body: BodyInit | undefined;
        if (request.json !== undefined) {
          extra["content-type"] ??= "application/json";
          body = JSON.stringify(request.json);
        } else if (request.bytes) {
          body = Buffer.alloc(request.bytes.size, request.bytes.fill);
        } else if (request.base64) {
          body = Buffer.from(request.base64, "base64");
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.replay.timeoutMs);
        res = await fetch(url, {
          method: request.method,
          headers: this.headers(jar, origin, extra),
          body,
          redirect: "manual",
          signal: controller.signal,
        });
        clearTimeout(timer);
        stream = !!request.stream;
        if (stream) controller.abort();
      }
      jar.absorb(res.headers.getSetCookie());
      const capture: Capture = {
        entry: entry.id,
        status: res.status,
        headers: collectHeaders(res),
        body: stream ? { type: "stream" } : await readBody(res),
        postedTo,
      };
      this.save(entry, capture);
      return capture;
    } catch (err) {
      return { entry: entry.id, status: 0, headers: {}, body: { type: "empty" }, error: String((err as Error).message ?? err) };
    }
  }

  /** Same-origin like the app's own pages: file bytes and listings refuse anything else. */
  private headers(jar: CookieJar, origin: string, extra: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { origin, "sec-fetch-site": "same-origin", ...extra };
    const cookie = jar.header();
    if (cookie) h.cookie = cookie;
    return h;
  }

  private save(entry: Entry, capture: Capture) {
    if (!entry.save) return;
    const root = capture.body.type === "json" || capture.body.type === "action" ? capture.body.value : null;
    for (const [name, path] of Object.entries(entry.save)) {
      const value = path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), root);
      if (typeof value === "string" || typeof value === "number") this.saved.set(name, String(value));
    }
  }
}

function collectHeaders(res: Response): Capture["headers"] {
  const out: Capture["headers"] = {};
  res.headers.forEach((value, name) => {
    if (name !== "set-cookie") out[name] = value;
  });
  const cookies = res.headers.getSetCookie();
  if (cookies.length) out["set-cookie"] = cookies;
  return out;
}

/**
 * The files of a ZIP (name, size, CRC-32) from its central directory. The raw bytes hold the time
 * the archive was built, so two identical servers already differ in them.
 */
function zipEntries(bytes: Uint8Array): { name: string; size: number; crc: number }[] {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("ZIP without an end record");
  let at = buf.readUInt32LE(end + 16);
  return Array.from({ length: buf.readUInt16LE(end + 10) }, () => {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("ZIP with a broken central directory");
    const nameLength = buf.readUInt16LE(at + 28);
    const size = buf.readUInt32LE(at + 24);
    /** 0xffffffff: the real size is the first value of the ZIP64 extra field, after its header. */
    const zip64 = at + 46 + nameLength + 4;
    const entry = {
      name: buf.toString("utf8", at + 46, at + 46 + nameLength),
      size: size === 0xffffffff ? Number(buf.readBigUInt64LE(zip64)) : size,
      crc: buf.readUInt32LE(at + 16),
    };
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    return entry;
  });
}

async function readBody(res: Response): Promise<CapturedBody> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0) return { type: "empty" };
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("text/x-component")) return { type: "action", value: decodeActionResult(bytes) };
  if (type.includes("application/zip") && res.status === 200 && bytes[0] === 0x50) {
    return { type: "json", value: zipEntries(bytes) };
  }
  const text = () => new TextDecoder().decode(bytes);
  if (type.includes("json")) {
    try {
      return { type: "json", value: JSON.parse(text()) };
    } catch {
      return { type: "text", value: text() };
    }
  }
  /** Rendered pages carry build ids and nonces; status and headers are their contract here. */
  if (type.includes("text/html")) return { type: "text", value: "<html document>" };
  if (type.startsWith("text/")) return { type: "text", value: text() };
  if (!type) {
    /** A body without a type is compared as text when it is text, so a type added by the other side cannot hide a change. */
    try {
      return { type: "text", value: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      /** Not UTF-8: compared by digest below. */
    }
  }
  return { type: "binary", sha256: createHash("sha256").update(bytes).digest("hex"), length: bytes.length };
}
