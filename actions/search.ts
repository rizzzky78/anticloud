"use server";

import { z } from "zod";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { searchFiles, SearchFilters } from "@/lib/search";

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

export const search = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { query, filters, cursor } = searchSchema.parse(payload);

  return searchFiles(
    { id: session.user.id, role: session.user.role as string },
    query,
    filters as SearchFilters,
    { cursor },
  );
});
