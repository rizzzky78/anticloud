import { type NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth-context";
import { listFilesPage } from "@/lib/file-list";
import { folderPathSchema } from "@/lib/paths";
import { toApiError, statusFor } from "@/lib/result";

export const runtime = "nodejs";

const querySchema = z.object({
  folderPath: folderPathSchema.optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
  sort: z.enum(["date", "name", "size"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  cursor: z.string().max(2048).optional(),
  before: z.string().max(2048).optional(),
});

/**
 * GET /api/files
 *
 * Returns files grouped by date bucket for the authenticated user.
 * Unauthenticated callers receive only PUBLIC files.
 *
 * Query params:
 *   folderPath — restrict to a virtual folder (optional)
 *   pageSize   — max items (default 50, max 200)
 *   sort, dir  — date | name | size, asc | desc
 *   cursor     — `nextCursor` from a previous response (next page)
 *   before     — `prevCursor` from a previous response (previous page)
 *
 * Response: { buckets, nextCursor, prevCursor }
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

    return Response.json(await listFilesPage(user, parsed.data));
  } catch (err) {
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
