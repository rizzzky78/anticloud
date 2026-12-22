/**
 * Error primitives.
 *
 * `AppError` is the one error type handlers throw for expected, user-facing
 * failures. It carries a stable machine `code`, a safe human `message`, and an
 * HTTP `status`. `toApiError()` is the only thing that ever crosses the wire —
 * it strips stack traces, internal causes, and status so handlers can never leak
 * internals to a client.
 */

/** Stable, client-safe error codes. Extend as phases need them. */
export type AppErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "READ_ONLY"
  | "SCAN_PENDING"
  | "INFECTED"
  | "INTERNAL";

const STATUS: Record<AppErrorCode, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  READ_ONLY: 423,
  SCAN_PENDING: 423,
  INFECTED: 423,
  INTERNAL: 500,
};

/** The only shape that should ever be serialized to a client. */
export interface ApiError {
  code: AppErrorCode;
  message: string;
}

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly status: number;

  constructor(code: AppErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AppError";
    this.code = code;
    this.status = STATUS[code];
    // Restore the prototype chain for reliable `instanceof` after transpilation.
    Object.setPrototypeOf(this, AppError.prototype);
  }

  /** Strip everything except the client-safe `{ code, message }`. */
  toApiError(): ApiError {
    return { code: this.code, message: this.message };
  }

  static badRequest(message = "Bad request"): AppError {
    return new AppError("BAD_REQUEST", message);
  }
  static unauthorized(message = "Authentication required"): AppError {
    return new AppError("UNAUTHORIZED", message);
  }
  static forbidden(message = "You do not have access to this resource"): AppError {
    return new AppError("FORBIDDEN", message);
  }
  static notFound(message = "Not found"): AppError {
    return new AppError("NOT_FOUND", message);
  }
  static conflict(message = "Conflict"): AppError {
    return new AppError("CONFLICT", message);
  }
  static rateLimited(message = "Too many requests"): AppError {
    return new AppError("RATE_LIMITED", message);
  }
  static readOnly(message = "This resource is read-only"): AppError {
    return new AppError("READ_ONLY", message);
  }
  /** Content is awaiting an antivirus verdict (plan/phase-25). */
  static scanPending(message = "This file is being scanned for viruses. Try again shortly."): AppError {
    return new AppError("SCAN_PENDING", message);
  }
  /** Content was flagged by the antivirus scanner (plan/phase-25). */
  static infected(message = "This file was flagged by the antivirus scanner and is blocked."): AppError {
    return new AppError("INFECTED", message);
  }
  static internal(message = "Internal server error"): AppError {
    return new AppError("INTERNAL", message);
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

/** Validation failure from `schema.parse()` (zod), detected structurally. */
function isValidationError(err: unknown): err is { issues: { message: string }[] } {
  return (
    err instanceof Error &&
    err.name === "ZodError" &&
    Array.isArray((err as { issues?: unknown }).issues)
  );
}

/**
 * Convert any thrown value into a client-safe `ApiError`. Known `AppError`s pass
 * their code/message through; zod validation failures become `BAD_REQUEST`
 * with their issue messages; anything else collapses to a generic 500 so raw
 * errors and stack traces never reach the client.
 */
export function toApiError(err: unknown): ApiError {
  if (isAppError(err)) return err.toApiError();
  if (isValidationError(err)) {
    const message = err.issues.map((i) => i.message).join("; ").slice(0, 500);
    return { code: "BAD_REQUEST", message: message || "Invalid request" };
  }
  return { code: "INTERNAL", message: "Internal server error" };
}

/** HTTP status for any thrown value (defaults to 500 for unexpected errors). */
export function statusFor(err: unknown): number {
  if (isAppError(err)) return err.status;
  return isValidationError(err) ? 400 : 500;
}

/** JSON error response in the one shape every route returns: `{ code, message }`. */
export function errorResponse(err: unknown, init?: ResponseInit): Response {
  const status = statusFor(err);
  if (status >= 500) console.error("[api] Unexpected error:", err);
  return Response.json(toApiError(err), { ...init, status });
}

/** What every server action returns: thrown messages are redacted by Next.js in production, returned ones are not. */
export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

/**
 * Wrap a server action body so expected failures (`AppError`, zod) come back as
 * `{ ok: false, error }` instead of a thrown (and, in production, redacted) error.
 */
export function safeAction<A extends unknown[], T>(fn: (...args: A) => Promise<T>) {
  return async (...args: A): Promise<ActionResult<T>> => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      // ponytail: Next.js control-flow errors (redirect, notFound, dynamic usage) all carry a
      // string `digest`; rethrow them like `unstable_rethrow` without importing next/* here
      // (this file is also loaded by the Bun worker).
      if (typeof (err as { digest?: unknown } | null)?.digest === "string") throw err;
      if (statusFor(err) >= 500) console.error("[action] Unexpected error:", err);
      return { ok: false, error: toApiError(err) };
    }
  };
}

/** Unwrap an `ActionResult`, rethrowing its error as an `AppError` built on this side of the wire. */
export function unwrap<T>(result: ActionResult<T>): T {
  if (result.ok) return result.data;
  throw new AppError(result.error.code, result.error.message);
}

/** Text for a toast: a caught error's own message, or `fallback` when it has none. */
export function errorMessage(err: unknown, fallback: string): string {
  const message = (err as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" && message ? message : fallback;
}
