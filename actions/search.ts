"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";
import { toSearchPage, type SearchPage } from "@/lib/api/types";

/**
 * Search action: a thin wrapper over the Rust API (RUST_MIGRATION.md R12.2). Zod is a cheap
 * first pass; Rust ranks, filters by access, pages and caches, and its error is returned as-is.
 * The result is mapped once by `toSearchPage` (nullables present, gate reason narrowed).
 */

const searchSchema = z.object({
  query: z.string().max(256).default(""),
  filters: z.object({
    tags: z.array(z.string().max(64)).max(20).optional(),
    dateRange: z.object({
      start: z.string().optional(),
      end: z.string().optional(),
    }).optional(),
    uploaderId: z.string().optional(),
    mimeType: z.string().optional(),
  }).default({}),
  cursor: z.string().max(1024).nullish(),
});

/** Full-text file search over what the caller can access (`GET /api/v1/search`). */
export const search = safeAction(async (payload: unknown): Promise<SearchPage> => {
  const { query, filters, cursor } = searchSchema.parse(payload);
  const page = await call(
    api.GET("/api/v1/search", {
      params: {
        query: {
          q: query,
          tags: filters.tags?.length ? filters.tags.join(",") : undefined,
          uploaderId: filters.uploaderId,
          mimeType: filters.mimeType,
          start: filters.dateRange?.start,
          end: filters.dateRange?.end,
          cursor: cursor ?? undefined,
        },
      },
    }),
  );
  return toSearchPage(page);
});
