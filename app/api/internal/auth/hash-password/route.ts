import { z } from "zod";
import { env } from "@/lib/env";
import { hashPassword } from "@/lib/auth-admin";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@/lib/password-policy";
import { AppError, errorResponse, type ApiError } from "@/lib/result";
import { hasBearerSecret } from "@/lib/secure-compare";

export const runtime = "nodejs";

const bodySchema = z.object({
  password: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
    .max(PASSWORD_MAX_LENGTH, `Password must be at most ${PASSWORD_MAX_LENGTH} characters`),
});

/**
 * POST /api/internal/auth/hash-password
 *
 * Internal auth bridge (RUST_MIGRATION.md R2.2): hashes `{ password }` with
 * Better-Auth's own `ctx.password.hash` (scrypt format) and returns `{ hash }`,
 * so the Rust API never re-implements password hashing (D1). Callers must send
 * `Authorization: Bearer <INTERNAL_API_SECRET>`; the route answers 503 while
 * the secret is unset (bridge disabled until R13). The password is never logged:
 * validation messages carry no input, and hashing errors are logged by
 * `errorResponse` without the request body.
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
    const { password } = bodySchema.parse(body);
    const hash = await hashPassword(password);
    return Response.json({ hash }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
