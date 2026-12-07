import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, vi } from "vitest";
import { act, cleanup } from "@testing-library/react";
import type * as Zustand from "zustand";
import { resetNavigation } from "../helpers/next-runtime";

beforeEach(() => resetNavigation());
afterEach(() => cleanup());

/**
 * Zustand stores (view preferences, upload queue) are module singletons, so a
 * test that switches to grid view would leak it into the next test. Following
 * zustand's testing guide, every store created through `create` is reset to
 * its initial state after each test, and its persisted copy is cleared.
 */
const storeResets = new Set<() => void>();
vi.mock("zustand", async (importOriginal) => {
  const actual = await importOriginal<typeof Zustand>();
  const track = <T>(creator: Zustand.StateCreator<T, [], []>) => {
    const store = actual.create(creator);
    const initial = store.getInitialState();
    storeResets.add(() => store.setState(initial, true));
    return store;
  };
  const create = (<T>(creator?: Zustand.StateCreator<T, [], []>) =>
    creator ? track(creator) : track) as typeof actual.create;
  return { ...actual, create };
});
afterEach(() => {
  localStorage.clear();
  act(() => storeResets.forEach((reset) => reset()));
});

// jsdom lacks these browser APIs that shadcn/Radix components touch.
if (!window.matchMedia) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
globalThis.ResizeObserver ??= NoopObserver as unknown as typeof ResizeObserver;
globalThis.IntersectionObserver ??= NoopObserver as unknown as typeof IntersectionObserver;
Element.prototype.scrollIntoView ??= vi.fn();
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= () => {};
