import type { Metadata } from "next";
import Image from "next/image";
import { Clock, KeyRound, LinkIcon, UploadCloud, User } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { LocalDate } from "@/components/relative-date";
import { ShareGate } from "@/components/share-gate";
import { api, call } from "@/lib/api/client";
import type { components } from "@/lib/api/schema";
import { AppError } from "@/lib/result";
import { SharedFileView } from "./shared-file-view";
import { SharedFolderView } from "./shared-folder-view";
import { RequestUploadForm } from "./request-upload-form";

/** Per-file cap of request links without their own limit (matches the upload route). */
const MAX_REQUEST_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export const metadata: Metadata = {
  title: "Shared with you · Anticloud",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type SearchParams = Record<string, string | string[] | undefined>;
type ShareContentView = components["schemas"]["ShareContentView"];
type ShareLinkFailure = components["schemas"]["ShareLinkFailure"];
type PublicShareView = components["schemas"]["PublicShareView"];

interface PageProps {
  params: Promise<{ token: string }>;
  searchParams: Promise<SearchParams>;
}

const UNAVAILABLE: Record<ShareLinkFailure, { title: string; body: string }> = {
  not_found: {
    title: "Link not found",
    body: "This share link does not exist or what it pointed to is no longer available.",
  },
  revoked: { title: "Link revoked", body: "The owner has turned off this share link." },
  expired: { title: "Link expired", body: "This share link has passed its expiry date." },
  exhausted: {
    title: "Link used up",
    body: "This share link has reached the limit its owner set.",
  },
};

/** Too many requests from the visitor's network address (often a shared office line). */
const THROTTLED = {
  title: "Too many requests",
  body: "Too many shared links were opened from your network just now. Wait a minute, then reload this page.",
};

function MessageCard({ title, body }: { title: string; body: string }) {
  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <LinkIcon className="size-4 text-muted-foreground" />
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="text-sm text-muted-foreground">{body}</CardContent>
    </Card>
  );
}

/** A query value Rust should see: a single, non-empty string (empty means "not given"). */
function queryValue(value: SearchParams[string]): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function SharedContent({ token, content }: { token: string; content: ShareContentView }) {
  const sharedBy = content.sharedBy ?? null;
  if (content.kind === "FOLDER" && content.folderName != null) {
    return <SharedFolderView token={token} content={content} />;
  }
  if (content.kind === "FILE" && content.file) {
    return (
      <SharedFileView
        file={content.file}
        contentUrl={`/api/s/${token}`}
        allowDownload={content.allowDownload}
        sharedBy={sharedBy}
        expiresAt={content.expiresAt ?? null}
        downloadsLeft={content.downloadsLeft ?? null}
      />
    );
  }
  if (content.kind === "REQUEST" && content.folderName != null) {
    return (
      <Card className="w-full max-w-lg">
        <CardHeader className="space-y-2">
          <CardTitle className="flex items-center gap-2 break-words text-base">
            <UploadCloud className="size-4 shrink-0 text-muted-foreground" />
            {content.label || `Upload files to ${content.folderName}`}
          </CardTitle>
          <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
            {sharedBy && (
              <Badge variant="outline" className="gap-1 font-normal">
                <User className="size-3" /> Requested by {sharedBy}
              </Badge>
            )}
            {content.expiresAt && (
              <Badge variant="outline" className="gap-1 font-normal">
                <Clock className="size-3" /> Open until <LocalDate iso={content.expiresAt} />
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Files you upload go to {sharedBy ?? "the owner"} and are visible to people with access to
            that folder. You cannot see other people&apos;s uploads.
          </p>
        </CardHeader>
        <CardContent>
          <RequestUploadForm
            token={token}
            maxBytes={Number(content.maxUploadBytes ?? MAX_REQUEST_UPLOAD_BYTES)}
            allowedExtensions={content.allowedExtensions}
            uploadsLeft={content.uploadsLeft ?? null}
          />
        </CardContent>
      </Card>
    );
  }
  return <MessageCard {...UNAVAILABLE.not_found} />;
}

/** Public landing page for every kind of share link — no account required. */
export default async function SharedLinkPage({ params, searchParams }: PageProps) {
  const [{ token }, query] = await Promise.all([params, searchParams]);
  /**
   * Rust resolves the token and this browser's grant cookie, records an ungated visit as a
   * view (and an opened folder file by name), and answers with exactly one of `unavailable`,
   * `gate` or `content`. A token it refuses outright (malformed) is "not found" here too.
   */
  let throttled = false;
  const view: PublicShareView = await call(
    api.GET("/api/v1/public/share/{token}", {
      params: { path: { token }, query: { dir: queryValue(query.dir), file: queryValue(query.file) } },
    }),
  ).catch((error: unknown) => {
    if (error instanceof AppError && (error.code === "NOT_FOUND" || error.code === "BAD_REQUEST")) {
      return { unavailable: "not_found" } satisfies PublicShareView;
    }
    if (error instanceof AppError && error.code === "RATE_LIMITED") {
      throttled = true;
      return {} satisfies PublicShareView;
    }
    throw error;
  });

  let body: React.ReactNode;
  if (throttled) {
    body = <MessageCard {...THROTTLED} />;
  } else if (view.unavailable) {
    body = <MessageCard {...UNAVAILABLE[view.unavailable]} />;
  } else if (view.gate) {
    const { gate } = view;
    body = (
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-1">
          <CardTitle className="flex items-center gap-2 break-words text-base">
            <KeyRound className="size-4 shrink-0 text-muted-foreground" />
            {gate.title}
          </CardTitle>
          {gate.sharedBy && (
            <p className="text-xs text-muted-foreground">Shared by {gate.sharedBy}</p>
          )}
        </CardHeader>
        <CardContent>
          <ShareGate
            token={token}
            needsPassword={gate.needsPassword}
            otpEmail={gate.otpEmail ?? null}
            opensLeft={gate.opensLeft ?? null}
          />
        </CardContent>
      </Card>
    );
  } else if (view.content) {
    body = <SharedContent token={token} content={view.content} />;
  } else {
    body = <MessageCard {...UNAVAILABLE.not_found} />;
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-muted/30 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]">
      <div className="flex items-center gap-2 text-sm font-semibold text-muted-foreground">
        <Image src="/brand/logo-mark.png" alt="" width={16} height={16} className="size-4 rounded-[4px]" /> Anticloud
      </div>
      {body}
    </div>
  );
}
