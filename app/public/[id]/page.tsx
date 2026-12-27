import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Download, ExternalLink, KeyRound, User } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { AppError } from "@/lib/result";
import { LocalDate } from "@/components/relative-date";
import { formatBytes } from "@/lib/format";
import { MimeIcon } from "@/components/file-list-types";
import { LockedFileCard } from "@/components/locked-file-card";
import { FilePreview } from "@/components/file-preview";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * Read-only file viewer that works without a session. Access is resolved by
 * the central permission resolver (anonymous → PUBLIC files only), then the
 * optional access password. Unknown and forbidden files are both 404.
 */
export default async function PublicFilePage({ params }: PageProps) {
  const { id } = await params;
  /**
   * Live files only, read through the resolver as the visitor (anonymous visitors reach PUBLIC
   * files only), then the access password via the forwarded unlock cookie. Rust answers 404
   * for unknown and unreadable files alike.
   */
  const [session, file] = await Promise.all([
    getCurrentUser().catch(() => null),
    call(api.GET("/api/v1/public/files/{id}", { params: { path: { id } } })).catch(
      (error: unknown) => {
        if (error instanceof AppError && error.code === "NOT_FOUND") notFound();
        throw error;
      },
    ),
  ]);

  const meta = {
    id: file.id,
    displayName: file.displayName,
    mimeType: file.mimeType,
    size: file.size,
  };

  const backLink = (
    <div className="mx-auto mb-2 w-full max-w-4xl">
      <Link
        href="/public"
        className="-ml-1 inline-flex min-h-10 items-center gap-1 rounded-md px-1 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <ArrowLeft className="size-4" /> Public files
      </Link>
    </div>
  );

  if (file.locked) {
    return (
      <>
        {backLink}
        <LockedFileCard file={meta} />
      </>
    );
  }

  /** Withheld by the antivirus gate: no preview or download, and no reason shown. */
  const blocked = file.blocked;
  const src = `/api/files/${file.id}`;
  const mime = file.mimeType;

  return (
    <>
      {backLink}
      <Card className="mx-auto w-full max-w-4xl">
        <CardHeader className="space-y-3">
          <div className="flex items-start gap-3">
            <div className="hidden shrink-0 rounded-lg border bg-muted/60 p-3 sm:block">
              <MimeIcon mimeType={mime} className="size-6 text-muted-foreground" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <CardTitle className="text-base leading-snug break-words sm:text-lg" role="heading" aria-level={1}>
                {file.displayName}
              </CardTitle>
              <p className="text-xs break-all text-muted-foreground">
                {formatBytes(meta.size)} · {mime} · <LocalDate iso={file.createdAt} />
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {file.ownerName && (
              <Badge variant="outline" className="gap-1 font-normal">
                <User className="size-3" /> {file.ownerName}
              </Badge>
            )}
            {file.hasPassword && (
              <Badge variant="outline" className="gap-1 font-normal">
                <KeyRound className="size-3" /> Password protected
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {blocked ? (
            <p className="rounded-md border bg-muted/40 px-4 py-6 text-center text-sm text-muted-foreground">
              This file is not available for download right now.
            </p>
          ) : (
            <div className="flex min-w-0 justify-center">
              <FilePreview fileId={file.id} name={file.displayName} mimeType={mime} size={meta.size} />
            </div>
          )}
          <div className="flex flex-col gap-2 sm:flex-row">
            {!blocked && (
              <Button asChild className="h-11 flex-1 sm:h-10">
                <a href={`${src}?download=1`}>
                  <Download className="mr-2 size-4" /> Download
                </a>
              </Button>
            )}
            {session && (
              <Button asChild variant="outline" className="h-11 flex-1 sm:h-10">
                <Link href={`/files/${file.id}`}>
                  <ExternalLink className="mr-2 size-4" /> Open in app
                </Link>
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </>
  );
}
