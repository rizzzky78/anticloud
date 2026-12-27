"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import type { components } from "@/lib/api/schema";
import { safeAction } from "@/lib/result";

/**
 * File note actions: thin wrappers over the Rust API (RUST_MIGRATION.md R12.2). Zod is a
 * cheap first pass; Rust checks access, the read-only lock, versioning, the `note:` cache,
 * search, owner notification and audit, and its error is returned as-is.
 */

const fileIdSchema = z.object({ fileId: z.string().min(1) });

const saveNoteSchema = z.object({
  fileId: z.string().min(1),
  /** Generous cap; a blank body is a valid clear. */
  body: z.string().max(100_000),
  /** Version the editor started from, 0 for a new note. */
  baseVersion: z.number().int().min(0),
});

const historySchema = z.object({
  fileId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional().default(20),
});

export interface NoteSnapshot {
  id: string;
  version: number;
  body: string;
  authorId: string | null;
  authorName: string | null;
  createdAt: Date;
}

/** Rust's snapshot with the `Date` and `null`s the components expect. */
function toSnapshot(note: components["schemas"]["NoteSnapshot"]): NoteSnapshot {
  return {
    id: note.id,
    version: note.version,
    body: note.body,
    authorId: note.authorId ?? null,
    authorName: note.authorName ?? null,
    createdAt: new Date(note.createdAt),
  };
}

/**
 * Current (highest-version) note of a file, `null` when none was written yet; any access
 * level may read it (`GET /api/v1/files/{id}/note`).
 */
export const getCurrentNote = safeAction(async (
  payload: z.infer<typeof fileIdSchema>,
): Promise<NoteSnapshot | null> => {
  const { fileId } = fileIdSchema.parse(payload);
  const note = await call(
    api.GET("/api/v1/files/{id}/note", { params: { path: { id: fileId } } }),
  );
  return note ? toSnapshot(note) : null;
});

/**
 * Save a new note version (`PUT /api/v1/files/{id}/note`). `CONFLICT` when someone saved a newer
 * version than `baseVersion` meanwhile, so nobody's text is replaced unseen.
 */
export const saveNote = safeAction(async (
  payload: z.infer<typeof saveNoteSchema>,
): Promise<NoteSnapshot> => {
  const { fileId, body, baseVersion } = saveNoteSchema.parse(payload);
  const note = await call(
    api.PUT("/api/v1/files/{id}/note", { params: { path: { id: fileId } }, body: { body, baseVersion } }),
  );
  return toSnapshot(note);
});

/** Newest-first version history; owner and ADMIN+ only (`GET /api/v1/files/{id}/note/history`). */
export const getNoteHistory = safeAction(async (
  payload: z.input<typeof historySchema>,
): Promise<NoteSnapshot[]> => {
  const { fileId, limit } = historySchema.parse(payload);
  const rows = await call(
    api.GET("/api/v1/files/{id}/note/history", {
      params: { path: { id: fileId }, query: { limit } },
    }),
  );
  return rows.map(toSnapshot);
});
