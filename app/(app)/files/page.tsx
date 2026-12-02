import { Fragment } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import {
  listFilesGrouped,
  listSubfolders,
  listUserFolderPaths,
  type FileSort,
} from "@/lib/file-list";
import { FileList } from "@/components/file-list";
import { FolderToolbar } from "@/components/folder-toolbar";
import { SortSelect } from "@/components/sort-select";
import { PageHeader } from "@/components/page-header";
import { getFolderAccess } from "@/lib/folders";
import { normalizeFolderPath } from "@/lib/paths";
import type { Role } from "@prisma/client";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";

interface PageProps {
  searchParams: Promise<{
    folderPath?: string;
    page?: string;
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
  const { page = "1", pageSize = "50" } = params;
  const sort: FileSort =
    params.sort === "name" || params.sort === "size" ? params.sort : "date";
  const dir: "asc" | "desc" =
    params.dir === "asc" || params.dir === "desc"
      ? params.dir
      : sort === "name"
        ? "asc"
        : "desc";

  const currentPage = Math.max(1, parseInt(page, 10));
  const limit = Math.min(200, Math.max(1, parseInt(pageSize, 10)));
  const offset = (currentPage - 1) * limit;

  const user = { id: session.user.id, role: session.user.role as string };

  // Fetch data concurrently
  const [buckets, subfolders, folderPaths, folderAccess] = await Promise.all([
    listFilesGrouped(user, { folderPath, pageSize: limit, offset, sort, dir }),
    listSubfolders(user, folderPath),
    listUserFolderPaths(user),
    getFolderAccess({ id: user.id, role: user.role as Role }, folderPath),
  ]);

  // Build breadcrumbs
  const segments = folderPath.split("/").filter(Boolean);
  const breadcrumbs = [{ label: "Files", path: "/" }];
  let runningPath = "";
  for (const segment of segments) {
    runningPath += "/" + segment;
    breadcrumbs.push({ label: segment, path: runningPath });
  }

  const totalFetched = buckets.reduce((acc, b) => acc + b.files.length, 0);
  const hasNextPage = totalFetched === limit;

  const getPaginationUrl = (pageNumber: number) => {
    return `/files?folderPath=${encodeURIComponent(folderPath)}&page=${pageNumber}&pageSize=${limit}&sort=${sort}&dir=${dir}`;
  };

  return (
    <div className="flex flex-1 flex-col gap-6">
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
                          href={`/files?folderPath=${encodeURIComponent(bc.path)}`}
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
              canManage={folderAccess.canManage}
              ownerName={folderAccess.ownerName}
              isOwner={folderAccess.ownerId === user.id}
            />
          </>
        }
      />

      {/* File List Grid & Tables */}
      <div className="min-w-0 flex-1">
        <FileList
          buckets={buckets}
          subfolders={subfolders}
          folderPaths={folderPaths}
          userId={session.user.id}
          userRole={session.user.role as string}
          currentFolderPath={folderPath}
        />
      </div>

      {/* Pagination Footer */}
      {(currentPage > 1 || hasNextPage) && (
        <div className="flex justify-center border-t pt-4">
          <Pagination>
            <PaginationContent>
              {currentPage > 1 && (
                <PaginationItem>
                  <PaginationPrevious
                    href={getPaginationUrl(currentPage - 1)}
                  />
                </PaginationItem>
              )}
              {hasNextPage && (
                <PaginationItem>
                  <PaginationNext href={getPaginationUrl(currentPage + 1)} />
                </PaginationItem>
              )}
            </PaginationContent>
          </Pagination>
        </div>
      )}
    </div>
  );
}
