"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

const scanStatusSchema = z.object({ fileId: z.string().min(1).max(128) });

/**
 * Current antivirus status of a file's content (plan/phase-25), polled by the detail page and
 * the upload tray while a scan is pending. `phase` says where a PENDING scan stands. Rust
 * checks read access; the signature is not returned here, the page reloads its own data once
 * the status settles.
 */
export const getScanStatus = safeAction(async (payload: unknown) => {
  const { fileId } = scanStatusSchema.parse(payload);
  return call(api.GET("/api/v1/files/{id}/scan-status", { params: { path: { id: fileId } } }));
});
