import { vi } from "vitest";

/**
 * Framework boundary shims for code running outside the Next.js server.
 *
 * Only the request-scoped APIs Next.js injects at runtime are replaced; every
 * application module, the database, Redis and MinIO stay real:
 *
 *  next/headers     backed by tests/helpers/request-context.ts (per-test
 *                   headers + a mutable cookie jar)
 *  next/cache       revalidation is a no-op outside the Next.js cache
 *  next/navigation  redirect()/notFound() throw digest-carrying errors;
 *                   router hooks return tests/helpers/next-runtime.ts state
 */
vi.mock("next/headers", async () => {
  const { getRequestState } = await import("../helpers/request-context");
  function cookieStore() {
    const jar = getRequestState().cookies;
    const store = {
      get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
      getAll: (name?: string) =>
        [...jar].filter(([k]) => !name || k === name).map(([k, v]) => ({ name: k, value: v })),
      has: (name: string) => jar.has(name),
      set: (...args: unknown[]) => {
        const [a, b, opts] = args as [
          string | { name: string; value: string; maxAge?: number },
          string?,
          { maxAge?: number }?,
        ];
        const c = typeof a === "string" ? { name: a, value: b ?? "", ...(opts ?? {}) } : a;
        if (c.maxAge === 0 || c.value === "") jar.delete(c.name);
        else jar.set(c.name, c.value);
        return store;
      },
      delete: (name: string | { name: string }) => {
        jar.delete(typeof name === "string" ? name : name.name);
        return store;
      },
      get size() {
        return jar.size;
      },
      toString: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
    };
    return store;
  }
  return {
    headers: async () => {
      const { headers, cookies } = getRequestState();
      const h = new Headers(headers);
      if (cookies.size) h.set("cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
      return h;
    },
    cookies: async () => cookieStore(),
    draftMode: async () => ({ isEnabled: false, enable() {}, disable() {} }),
  };
});

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  updateTag: vi.fn(),
  refresh: vi.fn(),
  unstable_cache: <T extends (...a: never[]) => unknown>(fn: T) => fn,
  unstable_noStore: () => {},
  cacheLife: () => {},
  cacheTag: () => {},
}));

vi.mock("next/navigation", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { NextControlFlow, routerMock, navigationState } = await import("../helpers/next-runtime");
  return {
    ...actual,
    redirect: (url: string) => {
      throw new NextControlFlow("redirect", url);
    },
    permanentRedirect: (url: string) => {
      throw new NextControlFlow("redirect", url);
    },
    notFound: () => {
      throw new NextControlFlow("notFound");
    },
    forbidden: () => {
      throw new NextControlFlow("forbidden");
    },
    unauthorized: () => {
      throw new NextControlFlow("unauthorized");
    },
    useRouter: () => routerMock,
    usePathname: () => navigationState.pathname,
    useSearchParams: () => navigationState.searchParams,
    useParams: () => navigationState.params,
  };
});

vi.mock("server-only", () => ({}));
