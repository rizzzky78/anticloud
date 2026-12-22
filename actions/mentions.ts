"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * Mention actions: thin wrappers over the Rust API (RUST_MIGRATION.md R12.2). Zod is a cheap
 * first pass; Rust requires ADMIN access, notifies the mentioned user, re-resolves
 * mention-based access, refreshes search and audits, and its error is returned as-is.
 */

const addMentionSchema = z.object({
  fileId: z.string().min(1),
  mentionedUserId: z.string().min(1),
});

const removeMentionSchema = z.object({
  fileId: z.string().min(1),
  mentionedUserId: z.string().min(1),
});

/** Mention a user on a file (`POST /api/v1/files/{id}/mentions`). */
export const addMention = safeAction(async (payload: z.infer<typeof addMentionSchema>) => {
  const { fileId, mentionedUserId } = addMentionSchema.parse(payload);
  return call(
    api.POST("/api/v1/files/{id}/mentions", {
      params: { path: { id: fileId } },
      body: { mentionedUserId },
    }),
  );
});

/** Remove a mention from a file; idempotent (`DELETE /api/v1/files/{id}/mentions/{user_id}`). */
export const removeMention = safeAction(async (payload: z.infer<typeof removeMentionSchema>) => {
  const { fileId, mentionedUserId } = removeMentionSchema.parse(payload);
  return call(
    api.DELETE("/api/v1/files/{id}/mentions/{user_id}", {
      params: { path: { id: fileId, user_id: mentionedUserId } },
    }),
  );
});
