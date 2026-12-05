import { type NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth-context";
import {
  listDeletedFilesForUser,
  listFilesPage,
  listRecentFilesPage,
  listStarredFilesPage,
} from "@/lib/file-list";
import { parseSearchFilters, searchFiles } from "@/lib/search";
import { folderPathSchema } from "@/lib/paths";
import { AppError, errorResponse } from "@/lib/result";

export const runtime = "nodejs";

const querySchema = z.object({
  view: z.enum(["folder", "starred", "recent", "trash", "search"]).default("folder"),
  folderPath: folderPathSchema.optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
  sort: z.enum(["date", "name", "size"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  cursor: z.string().max(2048).optional(),
  before: z.string().max(2048).optional(),
  // view=search
  q: z.string().max(256).optional(),
  tags: z.string().max(1024).optional(),
  uploaderId: z.string().max(128).optional(),
  mimeType: z.string().max(255).optional(),
  start: z.string().max(64).optional(),
  end: z.string().max(64).optional(),
});

/**
 * GET /api/files
 *
 * Keyset-paginated file listings, used for the first page by API clients and
 * for "load more" by the infinite-scrolling lists. Every view is scoped by the
 * central permission predicate (`accessibleFilesSql`) in its lib function.
 *
 * Query params:
 *   view       — folder (default) | starred | recent | trash | search
 *   folderPath — restrict to a virtual folder (view=folder)
 *   pageSize   — max items (default 50, max 200)
 *   sort, dir  — date | name | size, asc | desc (view=folder)
 *   cursor     — `nextCursor` from a previous response (next page)
 *   before     — `prevCursor` from a previous response (view=folder)
 *   q, tags, uploaderId, mimeType, start, end — view=search
 *
 * Response:
 *   folder | starred | recent → { buckets, nextCursor, prevCursor }
 *   trash                     → { files, nextCursor }
 *   search                    → { results, nextCursor }
 *
 * Unauthenticated callers may only use view=folder, which returns PUBLIC files.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getCurrentUser().catch(() => null);
    const user = session ? { id: session.user.id, role: session.user.role as string } : null;

    const parsed = querySchema.safeParse(
      Object.fromEntries(request.nextUrl.searchParams),
    );
    if (!parsed.success) {
      return Response.json(
        { code: "BAD_REQUEST", message: parsed.error.issues.map((i) => i.message).join("; ") },
        { status: 400 },
      );
    }
    const { view, cursor, pageSize, ...params } = parsed.data;

    if (view === "folder") {
      const { folderPath, sort, dir, before } = params;
      return Response.json(
        await listFilesPage(user, { folderPath, sort, dir, before, cursor, pageSize }),
      );
    }
    if (!user) throw AppError.unauthorized();

    switch (view) {
      case "starred":
        return Response.json(await listStarredFilesPage(user, { cursor, pageSize }));
      case "recent":
        return Response.json(await listRecentFilesPage(user, { cursor, pageSize }));
      case "trash":
        return Response.json(await listDeletedFilesForUser(user, { cursor, pageSize }));
      case "search":
        return Response.json(
          await searchFiles(user, params.q ?? "", parseSearchFilters(params), { cursor }),
        );
    }
  } catch (err) {
    return errorResponse(err);
  }
}
