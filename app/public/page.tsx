import { Fragment } from "react";
import Link from "next/link";
import { Globe } from "lucide-react";
import { ANONYMOUS, api, call } from "@/lib/api/client";
import { toFilePage } from "@/lib/api/types";
import { EmptyState } from "@/components/empty-state";
import { FileList } from "@/components/file-list";
import { PageHeader } from "@/components/page-header";
import { SortSelect } from "@/components/sort-select";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { folderHref, normalizeFolderPath } from "@/lib/paths";

const PAGE_SIZE = 50;

interface PageProps {
  searchParams: Promise<{ folderPath?: string | string[]; sort?: string; dir?: string }>;
}

/**
 * Anonymous file browser: the folders and files of `/files`, limited to live PUBLIC files that
 * are not mention-restricted, and read-only. Always the anonymous view, even for signed-in
 * visitors. Password-protected files are listed but unlock on their own page.
 */
export default async function PublicFilesPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const folderPath = normalizeFolderPath([params.folderPath ?? "/"].flat()[0] ?? "/") ?? "/";
  const sort: "date" | "name" | "size" =
    params.sort === "name" || params.sort === "size" ? params.sort : "date";
  const dir: "asc" | "desc" =
    params.dir === "asc" || params.dir === "desc" ? params.dir : sort === "name" ? "asc" : "desc";
  /** Only a sort the person chose goes into the breadcrumb links. */
  const sortParams = new URLSearchParams(params.sort ? { sort, dir } : {});

  const [listing, subfolders] = await Promise.all([
    /** `view=public` lists as an anonymous visitor even when the forwarded cookie is signed in. */
    call(
      api.GET("/api/files", {
        params: { query: { view: "public", folderPath, pageSize: PAGE_SIZE, sort, dir } },
      }),
    ),
    call(
      api.GET("/api/v1/folders/children", {
        params: { query: { path: folderPath } },
        headers: ANONYMOUS,
      }),
    ),
  ]);
  /** The public view always answers with buckets; the `{ files }` shape is the trash view's. */
  if (!("buckets" in listing)) throw new Error("GET /api/files answered without buckets");
  const { buckets, nextCursor } = toFilePage(listing);

  /** Further pages of the same listing, fetched by the browser on scroll. */
  const pageUrl = `/api/files?${new URLSearchParams({
    view: "public",
    folderPath,
    pageSize: String(PAGE_SIZE),
    sort,
    dir,
  }).toString()}`;

  const segments = folderPath.split("/").filter(Boolean);
  const parents = segments.map((_, i) => ({
    label: i === 0 ? "Public files" : segments[i - 1],
    path: `/${segments.slice(0, i).join("/")}`,
  }));
  const isRoot = segments.length === 0;

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-6">
      <PageHeader
        icon={isRoot ? <Globe /> : undefined}
        title={isRoot ? "Public files" : segments[segments.length - 1]}
        description={isRoot ? "Files anyone can open without signing in." : undefined}
        eyebrow={
          !isRoot && (
            <Breadcrumb>
              <BreadcrumbList className="text-xs sm:text-sm">
                {parents.map((parent) => (
                  <Fragment key={parent.path}>
                    <BreadcrumbItem className="min-w-0">
                      <BreadcrumbLink asChild>
                        <Link
                          href={folderHref(parent.path, sortParams, "/public")}
                          className="block max-w-[10rem] truncate sm:max-w-[16rem]"
                        >
                          {parent.label}
                        </Link>
                      </BreadcrumbLink>
                    </BreadcrumbItem>
                    <BreadcrumbSeparator />
                  </Fragment>
                ))}
              </BreadcrumbList>
            </Breadcrumb>
          )
        }
        actions={<SortSelect sort={sort} dir={dir} />}
      />

      {isRoot && buckets.length === 0 && subfolders.length === 0 ? (
        <EmptyState title="No public files" description="Nothing has been shared publicly yet." />
      ) : (
        /** Keyed by query so loaded pages and the selection reset when the folder or sort changes. */
        <FileList
          key={pageUrl}
          buckets={buckets}
          nextCursor={nextCursor}
          pageUrl={pageUrl}
          subfolders={subfolders}
          currentFolderPath={folderPath}
          title={isRoot ? "Public files" : undefined}
          canUpload={false}
          publicView
        />
      )}
    </div>
  );
}
