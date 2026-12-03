import { NextRequest } from "next/server";
import { requestHeaders } from "./request-context";

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string | string[]>> }) => Promise<Response> | Response;

export interface RouteCall {
  method?: string;
  /** Path + query, e.g. `/api/files?folder=a`. Resolved against APP_URL. */
  path: string;
  params?: Record<string, string | string[]>;
  json?: unknown;
  form?: FormData;
  body?: BodyInit;
  headers?: HeadersInit;
}

/**
 * Invokes an App Router route handler the way Next.js does: a real
 * `NextRequest` carrying the current test session cookies and a `params`
 * promise. Use for every `app/api/**` handler.
 */
export async function callRoute(handler: Handler, call: RouteCall): Promise<Response> {
  const url = new URL(call.path, process.env.APP_URL ?? "http://localhost:3100");
  const headers = requestHeaders(call.headers);
  let body: BodyInit | undefined = call.body;
  if (call.json !== undefined) {
    body = JSON.stringify(call.json);
    headers.set("content-type", "application/json");
  } else if (call.form) {
    body = call.form;
  }
  const method = call.method ?? (body ? "POST" : "GET");
  const init = { method, headers, body, ...(body ? { duplex: "half" } : {}) } as ConstructorParameters<typeof NextRequest>[1];
  const req = new NextRequest(url, init);
  return handler(req, { params: Promise.resolve(call.params ?? {}) });
}

/** Read a JSON body, failing loudly with the raw text when it is not JSON. */
export async function readJson<T = unknown>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Expected JSON (status ${res.status}), got: ${text.slice(0, 300)}`);
  }
}
