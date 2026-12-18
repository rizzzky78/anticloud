import { z } from "zod";
import { env } from "@/lib/env";
import { revokeAllUserSessions } from "@/lib/auth-admin";
import { AppError, errorResponse, type ApiError } from "@/lib/result";
import { hasBearerSecret } from "@/lib/secure-compare";

export const runtime = "nodejs";

const bodySchema = z.object({
  userId: z.string().trim().min(1, "userId is required").max(128, "userId is too long"),
});

/**
 * POST /api/internal/auth/revoke-sessions
 *
 * Internal auth bridge (RUST_MIGRATION.md R2.2): signs the user out everywhere through
 * `revokeAllUserSessions` (disable user, delete user, sign out everywhere).
 * An unknown user is a no-op.
 * Callers must send `Authorization: Bearer <INTERNAL_API_SECRET>`; the route
 * answers 503 while the secret is unset (bridge disabled until R13). Answers
 * 204 on success.
 */
export async function POST(request: Request) {
  const secret = env.INTERNAL_API_SECRET;
  if (!secret) {
    return Response.json(
      { code: "INTERNAL", message: "Internal auth bridge is not configured" } satisfies ApiError,
      { status: 503 },
    );
  }
  if (!hasBearerSecret(request, secret)) return errorResponse(AppError.unauthorized());

  try {
    const body = await request.json().catch(() => {
      throw AppError.badRequest("Body must be valid JSON");
    });
    const { userId } = bodySchema.parse(body);
    await revokeAllUserSessions(userId);
    return new Response(null, { status: 204 });
  } catch (err) {
    return errorResponse(err);
  }
}
