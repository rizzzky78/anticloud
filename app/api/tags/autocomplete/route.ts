import { type NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth-context";
import { suggestTags } from "@/lib/tags";
import { AppError, toApiError, statusFor } from "@/lib/result";

export const runtime = "nodejs";

const querySchema = z.object({
  q: z.string().trim().min(1).max(64).toLowerCase(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

/**
 * GET /api/tags/autocomplete?q=<prefix>&limit=<n>
 *
 * Tags starting with `q`, most used first (see `lib/tags.ts`).
 * Response: { suggestions: string[] }
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getCurrentUser();
    if (!session) throw AppError.unauthorized();

    const { q, limit } = querySchema.parse({
      q: request.nextUrl.searchParams.get("q"),
      limit: request.nextUrl.searchParams.get("limit") ?? undefined,
    });

    return Response.json({ suggestions: await suggestTags({ id: session.user.id, role: session.user.role as string }, q, limit) });
  } catch (err) {
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
