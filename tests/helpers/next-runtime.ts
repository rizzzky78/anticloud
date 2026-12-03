import { vi } from "vitest";

/**
 * Errors thrown by the `redirect` / `notFound` shims. They carry a `digest`
 * like the real Next.js errors, so `safeAction` rethrows them.
 */
export class NextControlFlow extends Error {
  constructor(
    readonly kind: "redirect" | "notFound" | "forbidden" | "unauthorized",
    readonly target?: string,
  ) {
    super(kind === "redirect" ? `NEXT_REDIRECT:${target}` : `NEXT_${kind.toUpperCase()}`);
    this.name = "NextControlFlow";
  }
  get digest(): string {
    return this.kind === "redirect"
      ? `NEXT_REDIRECT;replace;${this.target};307;`
      : `NEXT_HTTP_ERROR_FALLBACK;${this.kind}`;
  }
}

/** Router spy shared by every `useRouter()` call in component tests. */
export const routerMock = {
  push: vi.fn(),
  replace: vi.fn(),
  refresh: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  prefetch: vi.fn(),
};

/** Values returned by `usePathname()` / `useSearchParams()` / `useParams()`. */
export const navigationState = {
  pathname: "/files",
  searchParams: new URLSearchParams(),
  params: {} as Record<string, string | string[]>,
};

export function resetNavigation(): void {
  Object.values(routerMock).forEach((fn) => fn.mockReset());
  navigationState.pathname = "/files";
  navigationState.searchParams = new URLSearchParams();
  navigationState.params = {};
}
