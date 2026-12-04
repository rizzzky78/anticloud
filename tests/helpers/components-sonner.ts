import { vi } from "vitest";

/**
 * Drop-in for the `sonner` module in component tests:
 *
 *   vi.mock("sonner", () => import("../helpers/components-sonner"));
 *
 * Toasts are a UI side channel (portal + timers); asserting on the calls keeps
 * tests deterministic while still checking the exact message shown.
 */
const base = vi.fn();
export const toast = Object.assign(base, {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  message: vi.fn(),
  loading: vi.fn(),
  dismiss: vi.fn(),
  promise: vi.fn(),
  custom: vi.fn(),
});

export function Toaster() {
  return null;
}
