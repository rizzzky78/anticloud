import { vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import { render, type RenderOptions } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ActionResult, AppErrorCode } from "@/lib/result";

/** Successful server-action result. */
export function ok<T>(data: T): ActionResult<T> {
  return { ok: true, data };
}

/** Failed server-action result, as `safeAction` returns it. */
export function fail(code: AppErrorCode, message: string): ActionResult<never> {
  return { ok: false, error: { code, message } };
}

/** A promise you resolve later, to observe pending / loading states. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * App-root providers every client component can rely on: app/layout.tsx wraps
 * the whole tree in a TooltipProvider, so a bare <Tooltip> works in the app
 * and must work in tests too. A caller-supplied wrapper is nested inside.
 */
function withAppProviders(Inner?: RenderOptions["wrapper"]) {
  return function AppProviders({ children }: { children: ReactNode }) {
    return <TooltipProvider>{Inner ? <Inner>{children}</Inner> : children}</TooltipProvider>;
  };
}

/** `render` (inside the app-root providers) + a `userEvent` instance bound to it. */
export function setup(ui: ReactElement, options?: RenderOptions) {
  const user = userEvent.setup();
  return { user, ...render(ui, { ...options, wrapper: withAppProviders(options?.wrapper) }) };
}

/**
 * Replace `navigator.clipboard.writeText` with a spy. Call AFTER `setup()`:
 * `userEvent.setup()` installs its own clipboard stub on `navigator`.
 */
export function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText, readText: vi.fn() }, configurable: true });
  return writeText;
}

/**
 * The Radix select trigger (role "combobox") whose displayed value matches.
 * Many selects in the app have no accessible label, so they are found by
 * what they currently show.
 */
export function comboboxShowing(text: string | RegExp, root: HTMLElement = document.body): HTMLElement {
  const all = [...root.querySelectorAll<HTMLElement>('[role="combobox"]')];
  const match = all.filter((el) =>
    typeof text === "string" ? el.textContent?.trim() === text : text.test(el.textContent ?? ""),
  );
  if (match.length !== 1) {
    throw new Error(
      `expected one combobox showing ${String(text)}, found ${match.length} (have: ${all.map((a) => JSON.stringify(a.textContent)).join(", ")})`,
    );
  }
  return match[0];
}
