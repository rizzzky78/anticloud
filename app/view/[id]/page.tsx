import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft, Download } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { AppError } from "@/lib/result";
import { formatBytes } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { FilePreview } from "@/components/file-preview";

export const metadata: Metadata = {
  title: "Preview · Anticloud",
  robots: { index: false, follow: false },
};

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * Full-viewport preview opened in its own tab from the file detail page.
 * Same gate as `/files/[id]`: signed in, read access, not deleted/expired,
 * and unlocked when password-protected (the unlock form lives on the detail page).
 */
export default async function FileViewPage({ params }: PageProps) {
  const { id } = await params;
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  /**
   * Access level, lock (the unlock cookie travels with the forwarded request) and antivirus
   * gate come from the detail endpoint, which answers 404 for missing and forbidden alike.
   */
  const detail = await call(api.GET("/api/v1/files/{id}", { params: { path: { id } } })).catch(
    (error: unknown) => {
      if (error instanceof AppError && error.code === "NOT_FOUND") notFound();
      throw error;
    },
  );
  const file = detail.file;

  // One response for missing and forbidden, so ids can't be probed. Superadmins get
  // soft-deleted and expired files from the detail endpoint; this viewer never shows them.
  const expired = !!file.expiresAt && Date.parse(file.expiresAt) <= Date.now();
  if (file.deletedAt || expired) notFound();
  if (detail.locked) redirect(`/files/${encodeURIComponent(id)}`);
  /** Withheld by the antivirus gate: the detail page explains why. */
  if (detail.scanBlocked) redirect(`/files/${encodeURIComponent(id)}`);

  return (
    <div className="flex h-dvh flex-col bg-muted/30">
      <header className="flex shrink-0 items-center gap-2 border-b bg-background px-2 pt-[env(safe-area-inset-top)] sm:gap-3 sm:px-4">
        <div className="flex h-14 w-full min-w-0 items-center gap-2 sm:gap-3">
          <Button variant="ghost" size="icon" asChild className="shrink-0">
            <Link href={`/files/${file.id}`} aria-label="Back to file details">
              <ArrowLeft />
            </Link>
          </Button>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-sm font-semibold sm:text-base" title={file.displayName}>
              {file.displayName}
            </h1>
            <p className="truncate text-xs text-muted-foreground">
              {formatBytes(file.size)} · {file.mimeType}
            </p>
          </div>
          <Button asChild variant="outline" size="sm" className="shrink-0">
            <a href={`/api/files/${file.id}?download=1`} download={file.displayName}>
              <Download />
              <span className="hidden sm:inline">Download</span>
            </a>
          </Button>
        </div>
      </header>
      <main className="min-h-0 flex-1 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:p-4">
        <FilePreview
          fileId={file.id}
          name={file.displayName}
          mimeType={file.mimeType}
          size={file.size}
          fill
        />
      </main>
    </div>
  );
}
