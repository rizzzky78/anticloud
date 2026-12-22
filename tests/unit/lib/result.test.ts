import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError, errorMessage, errorResponse, isAppError, safeAction, statusFor, toApiError, unwrap } from "@/lib/result";

describe("lib/result", () => {
  describe("AppError", () => {
    it.each([
      ["badRequest", "BAD_REQUEST", 400],
      ["unauthorized", "UNAUTHORIZED", 401],
      ["forbidden", "FORBIDDEN", 403],
      ["notFound", "NOT_FOUND", 404],
      ["conflict", "CONFLICT", 409],
      ["readOnly", "READ_ONLY", 423],
      ["rateLimited", "RATE_LIMITED", 429],
      ["internal", "INTERNAL", 500],
    ] as const)("%s() maps to %s / %i", (factory, code, status) => {
      const err = AppError[factory]();
      expect(err).toBeInstanceOf(AppError);
      expect(isAppError(err)).toBe(true);
      expect(err.code).toBe(code);
      expect(err.status).toBe(status);
      expect(err.toApiError()).toEqual({ code, message: err.message });
    });
  });

  describe("toApiError / statusFor", () => {
    it("passes AppError code and message through", () => {
      const err = AppError.forbidden("nope");
      expect(toApiError(err)).toEqual({ code: "FORBIDDEN", message: "nope" });
      expect(statusFor(err)).toBe(403);
    });

    it("turns zod errors into BAD_REQUEST with issue messages", () => {
      const parsed = z.object({ name: z.string().min(3, "name too short") }).safeParse({ name: "a" });
      expect(parsed.success).toBe(false);
      const err = parsed.error!;
      expect(toApiError(err)).toEqual({ code: "BAD_REQUEST", message: "name too short" });
      expect(statusFor(err)).toBe(400);
    });

    it("hides unexpected errors behind a generic INTERNAL", () => {
      const err = new Error("db password is hunter2");
      expect(toApiError(err)).toEqual({ code: "INTERNAL", message: "Internal server error" });
      expect(statusFor(err)).toBe(500);
      expect(statusFor("string thrown")).toBe(500);
    });
  });

  describe("errorResponse", () => {
    it("serializes only { code, message } with the right status", async () => {
      const res = errorResponse(AppError.notFound("missing"));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "missing" });
    });
  });

  describe("safeAction / unwrap", () => {
    it("wraps a resolved value as ok", async () => {
      const action = safeAction(async (n: number) => n * 2);
      await expect(action(21)).resolves.toEqual({ ok: true, data: 42 });
    });

    it("returns expected failures instead of throwing", async () => {
      const action = safeAction(async () => {
        throw AppError.conflict("taken");
      });
      await expect(action()).resolves.toEqual({ ok: false, error: { code: "CONFLICT", message: "taken" } });
    });

    it("rethrows Next.js control-flow errors carrying a digest", async () => {
      const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/x;307;" });
      const action = safeAction(async () => {
        throw redirect;
      });
      await expect(action()).rejects.toBe(redirect);
    });

    it("unwrap returns data or throws an AppError rebuilt from the result", () => {
      expect(unwrap({ ok: true, data: "x" })).toBe("x");
      expect(() => unwrap({ ok: false, error: { code: "FORBIDDEN", message: "no" } })).toThrowError(
        expect.objectContaining({ code: "FORBIDDEN", message: "no", status: 403 }),
      );
    });
  });

  describe("gaps: AppError details", () => {
    it.each([
      ["badRequest", "Bad request"],
      ["unauthorized", "Authentication required"],
      ["forbidden", "You do not have access to this resource"],
      ["notFound", "Not found"],
      ["conflict", "Conflict"],
      ["rateLimited", "Too many requests"],
      ["readOnly", "This resource is read-only"],
      ["internal", "Internal server error"],
    ] as const)("%s() defaults its message to %j", (factory, message) => {
      expect(AppError[factory]().message).toBe(message);
    });

    it("is a named Error that keeps its cause but never serializes it", () => {
      const cause = new Error("pg: connection refused");
      const err = new AppError("INTERNAL", "boom", { cause });
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe("AppError");
      expect(err.cause).toBe(cause);
      expect(err.toApiError()).toEqual({ code: "INTERNAL", message: "boom" });
      expect(JSON.stringify(err.toApiError())).not.toContain("pg:");
    });

    it.each([[null], [undefined], ["FORBIDDEN"], [{ code: "FORBIDDEN", status: 403 }], [new Error("x")]])(
      "isAppError(%j) is false for look-alikes",
      (value) => {
        expect(isAppError(value)).toBe(false);
      },
    );
  });

  describe("gaps: validation errors", () => {
    it("joins every issue message with '; '", () => {
      const parsed = z.object({ a: z.string(), b: z.number() }).safeParse({});
      expect(toApiError(parsed.error).message.split("; ")).toHaveLength(2);
    });

    it("caps the joined message at 500 characters", () => {
      const parsed = z.array(z.string().min(1, "x".repeat(100))).safeParse(["", "", "", "", "", "", ""]);
      const { code, message } = toApiError(parsed.error);
      expect(code).toBe("BAD_REQUEST");
      expect(message).toHaveLength(500);
    });

    it("detects zod errors structurally and falls back to 'Invalid request' for empty messages", () => {
      const fake = Object.assign(new Error("x"), { name: "ZodError", issues: [{ message: "" }] });
      expect(toApiError(fake)).toEqual({ code: "BAD_REQUEST", message: "Invalid request" });
      expect(statusFor(fake)).toBe(400);
    });

    it("does not treat non-Error objects shaped like zod errors as validation errors", () => {
      const plain = { name: "ZodError", issues: [{ message: "leak" }] };
      expect(toApiError(plain)).toEqual({ code: "INTERNAL", message: "Internal server error" });
      const noIssues = Object.assign(new Error("x"), { name: "ZodError" });
      expect(statusFor(noIssues)).toBe(500);
    });
  });

  describe("gaps: errorResponse", () => {
    it("keeps extra init (headers) but always uses the error's status", async () => {
      const res = errorResponse(AppError.rateLimited(), { status: 200, headers: { "Retry-After": "30" } });
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("30");
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      expect(await res.json()).toEqual({ code: "RATE_LIMITED", message: "Too many requests" });
    });

    it("logs unexpected errors server-side and returns a generic 500", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const res = errorResponse(new Error("secret detail"));
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain("secret detail");
      expect(log).toHaveBeenCalledOnce();
    });

    it("does not log expected 4xx errors", () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      errorResponse(AppError.forbidden());
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe("gaps: safeAction", () => {
    it("returns zod failures as BAD_REQUEST", async () => {
      const action = safeAction(async (input: unknown) => z.object({ id: z.string() }).parse(input));
      const result = await action({});
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ error: { code: "BAD_REQUEST" } });
    });

    it("redacts unexpected errors to INTERNAL and logs them", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const action = safeAction(async () => {
        throw new TypeError("cannot read properties of undefined");
      });
      await expect(action()).resolves.toEqual({ ok: false, error: { code: "INTERNAL", message: "Internal server error" } });
      expect(log).toHaveBeenCalledOnce();
    });

    it.each([[null], [undefined], ["thrown string"], [42]])("handles a thrown non-error %j", async (value) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const action = safeAction(async () => {
        throw value;
      });
      await expect(action()).resolves.toEqual({ ok: false, error: { code: "INTERNAL", message: "Internal server error" } });
    });

    it("does not rethrow errors whose digest is not a string", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const action = safeAction(async () => {
        throw Object.assign(new Error("x"), { digest: 123 });
      });
      await expect(action()).resolves.toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    });

    it("forwards every argument", async () => {
      const action = safeAction(async (a: number, b: string, c: boolean) => `${a}${b}${c}`);
      await expect(action(1, "x", true)).resolves.toEqual({ ok: true, data: "1xtrue" });
    });

    it("unwrap rebuilds an AppError instance with the right status", () => {
      try {
        unwrap({ ok: false, error: { code: "READ_ONLY", message: "locked" } });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).status).toBe(423);
      }
    });
  });

  it.each([
    ["an Error", new Error("boom"), "boom"],
    ["a plain error object, as Better-Auth returns", { message: "boom" }, "boom"],
    ["an empty message", { message: "" }, "fallback"],
    ["a non-string message", { message: 42 }, "fallback"],
    ["no error at all", null, "fallback"],
  ])("errorMessage reads %s", (_label, err, expected) => {
    expect(errorMessage(err, "fallback")).toBe(expected);
  });
});
