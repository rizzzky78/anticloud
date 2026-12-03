import { expect } from "vitest";
import type { ActionResult, AppErrorCode } from "@/lib/result";

/** Assert a server action succeeded and return its data. */
export function expectOk<T>(result: ActionResult<T>): T {
  if (!result.ok) {
    throw new Error(`Expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.data;
}

/** Assert a server action failed with `code` (and optionally a message match). */
export function expectErr<T>(result: ActionResult<T>, code: AppErrorCode, message?: string | RegExp) {
  expect(result.ok, `expected ${code} but action succeeded`).toBe(false);
  if (result.ok) return;
  expect(result.error.code).toBe(code);
  if (message) expect(result.error.message).toMatch(message);
  return result.error;
}
