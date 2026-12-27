import { Fragment } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { toFilePage } from "@/lib/api/types";
import { FileList } from "@/components/file-list";
import { FolderToolbar } from "@/components/folder-toolbar";
import { FolderDropZone } from "@/components/folder-drop-zone";
import { SortSelect } from "@/components/sort-select";
import { PageHeader } from "@/components/page-header";
import { folderHref, normalizeFolderPath } from "@/lib/paths";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";

interface PageProps {
  searchParams: Promise<{
    folderPath?: string;
    pageSize?: string;
    sort?: string;
    dir?: string;
  }>;
}

export default async function FilesPage({ searchParams }: PageProps) {
  const session = await getCurrentUser();
  if (!session) {
    redirect("/sign-in");
  }

  const params = await searchParams;
  const folderPath = normalizeFolderPath(params.folderPath ?? "/") ?? "/";
  const { pageSize = "50" } = params;
  const sort: "date" | "name" | "size" =
    params.sort === "name" || params.sort === "size" ? params.sort : "date";
  const dir: "asc" | "desc" =
    params.dir === "asc" || params.dir === "desc"
      ? params.dir
      : sort === "name"
        ? "asc"
        : "desc";

  /** Only a sort the person chose goes into the breadcrumb links. */
  const sortParams = new URLSearchParams(params.sort ? { sort, dir } : {});

  const limit = Math.min(200, Math.max(1, parseInt(pageSize, 10) || 50));

  const user = { id: session.user.id, role: session.user.role as string };

  // Fetch data concurrently
  // Only the first page renders on the server; FileList pulls the rest from
  // GET /api/files with the keyset cursor as the user scrolls.
  const [page, folderPaths, folderAccess, subfolders] = await Promise.all([
    call(
      api.GET("/api/files", {
        params: { query: { view: "folder", folderPath, pageSize: limit, sort, dir } },
      }),
    ),
    call(api.GET("/api/v1/folders/paths")),
    call(api.GET("/api/v1/folders/info", { params: { query: { path: folderPath } } })),
    call(api.GET("/api/v1/folders/children", { params: { query: { path: folderPath } } })),
  ]);
  /** The folder view always answers with buckets; the `{ files }` shape is the trash view's. */
  if (!("buckets" in page)) throw new Error("GET /api/files answered without buckets");
  const { buckets, nextCursor } = toFilePage(page);

  // Build breadcrumbs
  const segments = folderPath.split("/").filter(Boolean);
  const breadcrumbs = [{ label: "Files", path: "/" }];
  let runningPath = "";
  for (const segment of segments) {
    runningPath += "/" + segment;
    breadcrumbs.push({ label: segment, path: runningPath });
  }

  const pageUrl = `/api/files?${new URLSearchParams({
    view: "folder",
    folderPath,
    pageSize: String(limit),
    sort,
    dir,
  }).toString()}`;

  return (
    <FolderDropZone
      currentFolderPath={folderPath}
      canUpload={folderAccess.canUpload}
      className="flex flex-1 flex-col gap-6"
    >
      <PageHeader
        title={segments.length ? segments[segments.length - 1] : "Files"}
        eyebrow={
          segments.length > 0 && (
            <Breadcrumb>
              <BreadcrumbList className="text-xs sm:text-sm">
                {breadcrumbs.slice(0, -1).map((bc, idx) => (
                  <Fragment key={bc.path}>
                    {idx > 0 && <BreadcrumbSeparator />}
                    <BreadcrumbItem className="min-w-0">
                      <BreadcrumbLink asChild>
                        <Link
                          href={folderHref(bc.path, sortParams)}
                          className="block max-w-[10rem] truncate sm:max-w-[16rem]"
                        >
                          {bc.label}
                        </Link>
                      </BreadcrumbLink>
                    </BreadcrumbItem>
                  </Fragment>
                ))}
                <BreadcrumbSeparator />
              </BreadcrumbList>
            </Breadcrumb>
          )
        }
        actions={
          <>
            <SortSelect sort={sort} dir={dir} />
            <FolderToolbar
              currentFolderPath={folderPath}
              folderPaths={folderPaths}
              canUpload={folderAccess.canUpload}
              canCreateFolder={user.role !== "GUEST"}
              canManage={folderAccess.canManage}
              ownerName={folderAccess.ownerName ?? null}
              isOwner={folderAccess.ownerId === user.id}
            />
          </>
        }
      />

      {/* File List Grid & Tables */}
      <div className="min-w-0 flex-1">
        {/* Keyed by query so loaded pages, selection and in-flight requests
            reset when the folder or sort changes. */}
        <FileList
          key={pageUrl}
          buckets={buckets}
          nextCursor={nextCursor}
          pageUrl={pageUrl}
          subfolders={subfolders}
          folderPaths={folderPaths}
          userId={session.user.id}
          userRole={session.user.role as string}
          currentFolderPath={folderPath}
          canUpload={folderAccess.canUpload}
        />
      </div>
    </FolderDropZone>
  );
}
