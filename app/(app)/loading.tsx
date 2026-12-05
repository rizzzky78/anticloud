import { Skeleton } from "@/components/ui/skeleton";

// Shown inside the app shell while any route under (app) streams in.
export default function AppLoading() {
  return (
    <div
      className="flex flex-1 flex-col gap-6"
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="sr-only">Loading…</span>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-7 w-40 sm:h-8" />
        <Skeleton className="h-4 w-full max-w-sm" />
      </div>
      <div className="overflow-hidden rounded-xl border bg-card">
        {Array.from({ length: 8 }).map((_, i) => (
          <div
            key={i}
            className="flex items-center gap-3 border-b px-3 py-3 last:border-b-0 sm:px-4"
          >
            <Skeleton className="size-8 shrink-0 rounded-md" />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <Skeleton className="h-4 w-3/5 max-w-xs" />
              <Skeleton className="h-3 w-24 sm:hidden" />
            </div>
            <Skeleton className="hidden h-4 w-16 sm:block" />
            <Skeleton className="hidden h-4 w-20 @3xl/main:block" />
          </div>
        ))}
      </div>
    </div>
  );
}
