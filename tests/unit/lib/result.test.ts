import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError, errorResponse, isAppError, safeAction, statusFor, toApiError, unwrap } from "@/lib/result";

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
});
