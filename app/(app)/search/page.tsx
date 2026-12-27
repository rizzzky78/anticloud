import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { toSearchPage } from "@/lib/api/types";
import { FileList } from "@/components/file-list";
import { SearchFilters } from "@/components/search-filters";
import { SearchInput } from "@/components/search-input";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  Search,
  SlidersHorizontal,
  X,
  FileSearch,
} from "lucide-react";
import Link from "next/link";
import { LocalDate } from "@/components/relative-date";
import { SEARCH_MAX_LENGTH } from "@/lib/list-query";

interface PageProps {
  searchParams: Promise<{
    q?: string;
    tags?: string;
    uploaderId?: string;
    mimeType?: string;
    start?: string;
    end?: string;
  }>;
}

export default async function SearchPage({ searchParams }: PageProps) {
  const session = await getCurrentUser();
  if (!session) {
    redirect("/sign-in");
  }

  /** A hand-written or cut-off address narrows the search instead of failing it. */
  const raw = await searchParams;
  const text = (value: string | undefined, max: number) => (value ?? "").slice(0, max);
  const date = (value: string | undefined) => (value && Date.parse(value) ? value : "");
  const q = text(raw.q, SEARCH_MAX_LENGTH);
  const tags = text(raw.tags, 2048);
  const uploaderId = text(raw.uploaderId, 256);
  const mimeType = text(raw.mimeType, 256);
  const start = date(raw.start);
  const end = date(raw.end);

  // Fetch search results, folder paths and uploader name (if uploaderId set). Rust parses
  // the raw URL filters the way parseSearchFilters did (empty and invalid values are ignored).
  const [{ results, nextCursor }, folderPaths, uploaderUser] = await Promise.all([
    call(
      api.GET("/api/v1/search", {
        params: { query: { q, tags, uploaderId, mimeType, start, end } },
      }),
    ).then(toSearchPage),
    call(api.GET("/api/v1/folders/paths")),
    uploaderId
      ? call(api.GET("/api/v1/users/{id}", { params: { path: { id: uploaderId } } })).catch(
          () => null,
        )
      : Promise.resolve(null),
  ]);

  // Helper to construct clear-filter urls
  const getFilterClearUrl = (
    type: "tag" | "mime" | "uploader" | "date",
    val?: string,
  ) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);

    // Add other active parameters back
    if (type !== "tag" && tags) params.set("tags", tags);
    if (type === "tag" && tags && val) {
      const remaining = tags
        .split(",")
        .filter((t) => t.trim().toLowerCase() !== val.toLowerCase())
        .join(",");
      if (remaining) params.set("tags", remaining);
    }

    if (type !== "mime" && mimeType) params.set("mimeType", mimeType);
    if (type !== "uploader" && uploaderId) params.set("uploaderId", uploaderId);

    if (type !== "date") {
      if (start) params.set("start", start);
      if (end) params.set("end", end);
    }

    return `/search?${params.toString()}`;
  };

  const hasActiveFilters =
    !!tags ||
    !!uploaderId ||
    (!!mimeType && mimeType !== "all") ||
    !!start ||
    !!end;
  const showResults = !!q || hasActiveFilters;

  // Further result pages stream in from GET /api/files?view=search as the
  // user scrolls; the same params rebuild the same keyset query there.
  const pageUrl = `/api/files?${new URLSearchParams({
    view: "search",
    ...Object.fromEntries(
      Object.entries({ q, tags, uploaderId, mimeType, start, end }).filter(([, v]) => v),
    ),
  }).toString()}`;

  return (
    <div className="flex w-full min-w-0 flex-1 flex-col gap-5 sm:gap-6">
      <PageHeader
        icon={<Search />}
        title="Search"
        description="Full-text search across file names, tags, mentions and notes."
      />

      {/* Search Bar & Mobile Filters trigger */}
      <div className="flex items-center gap-2 sm:gap-3">
        <SearchInput
          className="flex-1"
          placeholder="Search files…"
        />

        {/* Mobile Filters Trigger */}
        <Sheet>
          <SheetTrigger asChild>
            <Button
              variant="outline"
              size="icon"
              className="relative size-10 shrink-0 border-b-input @3xl/main:hidden"
            >
              <SlidersHorizontal className="size-4" />
              {hasActiveFilters && (
                <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-primary" />
              )}
              <span className="sr-only">
                {hasActiveFilters ? "Filters (active)" : "Filters"}
              </span>
            </Button>
          </SheetTrigger>
          <SheetContent className="flex w-full flex-col gap-0 sm:max-w-sm">
            {/* SearchFilters renders its own visible heading. */}
            <SheetHeader className="sr-only">
              <SheetTitle>Filters</SheetTitle>
              <SheetDescription>Results update as you change filters.</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-[max(3.5rem,env(safe-area-inset-top))] pb-5 sm:px-6">
              <SearchFilters />
            </div>
            <div className="border-t px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
              <SheetClose asChild>
                <Button className="h-11 w-full">Show results</Button>
              </SheetClose>
            </div>
          </SheetContent>
        </Sheet>
      </div>

      {/* Active Filter Chips */}
      {hasActiveFilters && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            Filters:
          </span>

          {/* Tags */}
          {tags &&
            tags.split(",").map((tag) => (
              <Button
                key={tag}
                variant="secondary"
                size="xs"
                className="h-8 max-w-full gap-1 rounded-full px-3 text-xs sm:h-7"
                asChild
              >
                <Link href={getFilterClearUrl("tag", tag.trim())}>
                  #{tag.trim()}
                  <X className="size-3 text-muted-foreground hover:text-foreground" />
                </Link>
              </Button>
            ))}

          {/* Mime Type */}
          {mimeType && mimeType !== "all" && (
            <Button
              variant="secondary"
              size="xs"
              className="h-8 max-w-full gap-1 rounded-full px-3 text-xs sm:h-7"
              asChild
            >
              <Link href={getFilterClearUrl("mime")}>
                Type: {mimeType.split("/")[1] || mimeType}
                <X className="size-3 text-muted-foreground hover:text-foreground" />
              </Link>
            </Button>
          )}

          {/* Uploader */}
          {uploaderId && uploaderUser && (
            <Button
              variant="secondary"
              size="xs"
              className="h-8 max-w-full gap-1 rounded-full px-3 text-xs sm:h-7"
              asChild
            >
              <Link href={getFilterClearUrl("uploader")}>
                By: {uploaderUser.name}
                <X className="size-3 text-muted-foreground hover:text-foreground" />
              </Link>
            </Button>
          )}

          {/* Date range */}
          {(start || end) && (
            <Button
              variant="secondary"
              size="xs"
              className="h-8 max-w-full gap-1 rounded-full px-3 text-xs sm:h-7"
              asChild
            >
              <Link href={getFilterClearUrl("date")}>
                Uploaded: {start ? <LocalDate iso={start} pattern="LLL dd" /> : ""}
                {start && end ? " - " : ""}
                {end ? <LocalDate iso={end} pattern="LLL dd" /> : ""}
                <X className="size-3 text-muted-foreground hover:text-foreground" />
              </Link>
            </Button>
          )}
        </div>
      )}

      {/* Two Column Layout (Results + Desktop Sidebar) */}
      <div className="grid flex-1 grid-cols-1 items-start gap-6 @3xl/main:grid-cols-4 @3xl/main:gap-8">
        {/* Results Area */}
        <div className="flex h-full min-h-64 min-w-0 flex-1 flex-col @3xl/main:col-span-3 @3xl/main:min-h-[400px]">
          {!showResults ? (
            <Card className="flex flex-1 flex-col items-center justify-center rounded-2xl border-dashed bg-muted/5 px-4 py-12 text-center shadow-none sm:py-16">
              <CardContent className="space-y-4 max-w-md">
                <div className="flex justify-center">
                  <div className="p-4 bg-muted/50 rounded-2xl border text-muted-foreground/60 shadow-xs">
                    <Search className="size-10" />
                  </div>
                </div>
                <div className="space-y-1">
                  <h2 className="text-base font-semibold">
                    Search your files
                  </h2>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Type a query above or choose a filter from the panel to find
                    files. Your query searches display names, tags, mentions,
                    and collaborative notes.
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : results.length === 0 ? (
            <Card className="flex flex-1 flex-col items-center justify-center rounded-2xl border-dashed bg-muted/5 px-4 py-12 text-center shadow-none sm:py-16">
              <CardContent className="space-y-4 max-w-md">
                <div className="flex justify-center">
                  <div className="p-4 bg-muted/50 border border-border text-muted-foreground rounded-2xl shadow-xs">
                    <FileSearch className="size-10" />
                  </div>
                </div>
                <div className="space-y-1">
                  <h2 className="text-base font-semibold">No results</h2>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Nothing matches this search. Try other keywords or remove a
                    filter.
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : (
            <FileList
              key={pageUrl}
              files={results}
              nextCursor={nextCursor}
              pageUrl={pageUrl}
              userId={session.user.id}
              userRole={session.user.role as string}
              folderPaths={folderPaths}
            />
          )}
        </div>

        {/* Desktop Sidebar Filters */}
        <aside aria-label="Search filters" className="sticky top-20 hidden rounded-xl border bg-card p-5 shadow-xs @3xl/main:col-span-1 @3xl/main:block">
          <SearchFilters />
        </aside>
      </div>
    </div>
  );
}
