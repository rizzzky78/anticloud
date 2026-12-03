import { POST as uploadRoute } from "@/app/api/files/upload/route";
import { callRoute, readJson } from "./routes";

export interface UploadOptions {
  name?: string;
  content?: string | Uint8Array;
  mimeType?: string;
  folderPath?: string;
  visibility?: "PRIVATE" | "PUBLIC";
  password?: string;
  expiresAt?: Date;
}

export interface UploadedFile {
  id: string;
  sha256: string;
  duplicates: unknown[];
}

/**
 * Uploads real bytes through `POST /api/files/upload` as the current test
 * user (see `actAs`). The object lands in the test MinIO bucket and the row in
 * the test database, exactly as from the browser.
 */
export async function uploadFile(opts: UploadOptions = {}): Promise<UploadedFile> {
  const res = await uploadFileRaw(opts);
  if (res.status !== 201) throw new Error(`upload failed: ${res.status} ${await res.text()}`);
  return readJson<UploadedFile>(res);
}

/** Same as `uploadFile` but returns the raw Response (for asserting failures). */
export function uploadFileRaw(opts: UploadOptions = {}): Promise<Response> {
  const content = opts.content ?? `hello from ${opts.name ?? "test.txt"} ${Math.random()}`;
  const bytes = typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
  const headers: Record<string, string> = {
    "content-type": opts.mimeType ?? "text/plain",
    "content-length": String(bytes.byteLength),
    "x-display-name": encodeURIComponent(opts.name ?? "test.txt"),
    "x-folder-path": encodeURIComponent(opts.folderPath ?? "/"),
    "x-visibility": opts.visibility ?? "PRIVATE",
  };
  if (opts.password) headers["x-file-password"] = encodeURIComponent(opts.password);
  if (opts.expiresAt) headers["x-expires-at"] = opts.expiresAt.toISOString();
  return callRoute(uploadRoute, {
    method: "POST",
    path: "/api/files/upload",
    body: bytes,
    headers,
  });
}
