import type { Metadata } from "next";
import { CloudIcon, KeyRound, LinkIcon } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ShareGate } from "@/components/share-gate";
import {
  getShareAccess,
  isGated,
  maskEmail,
  recordShareAccess,
  type ResolvedShareLink,
  type ShareLinkFailure,
} from "@/lib/share-links";
import { SharedFileView } from "./shared-file-view";
import { SharedFolderView } from "./shared-folder-view";

export const metadata: Metadata = {
  title: "Shared with you · Anticloud",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type SearchParams = Record<string, string | string[] | undefined>;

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

function gateTitle(link: ResolvedShareLink): string {
  if (link.kind === "FILE") return link.file?.displayName ?? "Shared file";
  return link.folder?.name ?? "Shared folder";
}

function SharedContent({
  token,
  link,
  query,
}: {
  token: string;
  link: ResolvedShareLink;
  query: SearchParams;
}) {
  const sharedBy = link.createdBy?.name ?? null;
  if (link.kind === "FOLDER" && link.folder) {
    return (
      <SharedFolderView
        token={token}
        link={link}
        dir={typeof query.dir === "string" ? query.dir : undefined}
        fileId={typeof query.file === "string" ? query.file : undefined}
      />
    );
  }
  if (link.kind === "FILE" && link.file) {
    return (
      <SharedFileView
        file={link.file}
        contentUrl={`/api/s/${token}`}
        allowDownload={link.allowDownload}
        sharedBy={sharedBy}
        expiresAt={link.expiresAt}
        downloadsLeft={link.maxDownloads !== null ? link.maxDownloads - link.downloadCount : null}
      />
    );
  }
  return <MessageCard {...UNAVAILABLE.not_found} />;
}

/** Public landing page for every kind of share link — no account required. */
export default async function SharedLinkPage({ params, searchParams }: PageProps) {
  const [{ token }, query] = await Promise.all([params, searchParams]);
  const access = await getShareAccess(token);

  let body: React.ReactNode;
  if (!access.ok) {
    body = <MessageCard {...UNAVAILABLE[access.reason]} />;
  } else if (!access.granted) {
    const { link } = access;
    body = (
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-1">
          <CardTitle className="flex items-center gap-2 break-words text-base">
            <KeyRound className="size-4 shrink-0 text-muted-foreground" />
            {gateTitle(link)}
          </CardTitle>
          {link.createdBy && (
            <p className="text-xs text-muted-foreground">Shared by {link.createdBy.name}</p>
          )}
        </CardHeader>
        <CardContent>
          <ShareGate
            token={token}
            needsPassword={!!link.passwordHash}
            otpEmail={link.requireOtp && link.recipientEmail ? maskEmail(link.recipientEmail) : null}
            opensLeft={link.maxViews !== null ? link.maxViews - link.viewCount : null}
          />
        </CardContent>
      </Card>
    );
  } else {
    if (!isGated(access.link)) await recordShareAccess(access.link, "VIEW", { countView: true });
    body = <SharedContent token={token} link={access.link} query={query} />;
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-6 bg-muted/30 p-4">
      <div className="flex items-center gap-2 text-sm font-semibold text-muted-foreground">
        <CloudIcon className="size-4" /> Anticloud
      </div>
      {body}
    </div>
  );
}
