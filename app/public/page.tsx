import { Globe } from "lucide-react";
import { api, call } from "@/lib/api/client";
import { toFilePage } from "@/lib/api/types";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { PublicFileList } from "./public-file-list";

const PAGE_SIZE = 50;
/** Further pages of the same listing, fetched by the browser on scroll. */
const PAGE_URL = `/api/files?view=public&sort=date&pageSize=${PAGE_SIZE}`;

/**
 * Anonymous file browser: every live PUBLIC file (not mention-restricted),
 * newest first. Always the anonymous view, even for signed-in visitors.
 * Password-protected files are listed but unlock on their own page.
 */
export default async function PublicFilesPage() {
  /** `view=public` lists as an anonymous visitor even when the forwarded cookie is signed in. */
  const listing = await call(
    api.GET("/api/files", {
      params: {
        query: {
          view: "public",
          pageSize: PAGE_SIZE,
          sort: "date",
        },
      },
    }),
  );
  /** The public view always answers with buckets; the `{ files }` shape is the trash view's. */
  if (!("buckets" in listing)) throw new Error("GET /api/files answered without buckets");
  const { buckets, nextCursor } = toFilePage(listing);
  const files = buckets.flatMap((b) => b.files);

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 sm:gap-6">
      <PageHeader
        icon={<Globe />}
        title="Public files"
        description="Files anyone can open without signing in."
      />

      {files.length === 0 ? (
        <EmptyState
          title="No public files"
          description="Nothing has been shared publicly yet."
        />
      ) : (
        <PublicFileList initialFiles={files} initialCursor={nextCursor} pageUrl={PAGE_URL} />
      )}
    </div>
  );
}
