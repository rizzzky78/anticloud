"use client";

import { useState } from "react";
import { Share2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FileSharingPanel } from "@/components/file-sharing-panel";
import { ShareLinksPanel } from "@/components/share-links-panel";
import { ShareEmailPanel } from "@/components/share-email-panel";
import { canManage } from "@/lib/ui-access";
import type { FileMetaRecord } from "@/lib/api/types";

type ShareFile = Pick<
  FileMetaRecord,
  "id" | "displayName" | "visibility" | "isMentionRestricted" | "ownerId" | "isReadOnly"
>;

interface FileShareTabsProps {
  fileId: string;
  file: ShareFile;
  currentUserRole: string;
  currentUserId: string;
  /** Server-resolved manage right; falls back to the display-only heuristic. */
  canManageSharing?: boolean;
  onOpenVisibility?: () => void;
  onOpenConfig?: () => void;
  onSuccess?: () => void;
  /** Set while the antivirus gate blocks the file (sharing by link or email is disabled). */
  copyBlockedReason?: string | null;
}

/**
 * Every way to share one file: people and groups, public links (QR, caps,
 * view-only, analytics) and personal email links. Links and email are for
 * managers only and unavailable on mention-restricted files.
 */
export function FileShareTabs({ copyBlockedReason = null, ...props }: FileShareTabsProps) {
  const { fileId, file, currentUserId, currentUserRole, canManageSharing } = props;
  const [tab, setTab] = useState("people");
  const [inviteEmail, setInviteEmail] = useState<string | null>(null);

  const linksAllowed =
    (canManageSharing ?? canManage({ ...file, isReadOnly: false }, currentUserId, currentUserRole)) &&
    !file.isMentionRestricted;

  const people = (
    <FileSharingPanel
      {...props}
      onInviteEmail={
        linksAllowed
          ? (email) => {
              setInviteEmail(email);
              setTab("email");
            }
          : undefined
      }
    />
  );
  if (!linksAllowed) return people;

  return (
    <Tabs value={tab} onValueChange={setTab} className="min-w-0">
      <TabsList className="grid w-full grid-cols-3">
        <TabsTrigger value="people">People</TabsTrigger>
        <TabsTrigger value="links">Links</TabsTrigger>
        <TabsTrigger value="email">Email</TabsTrigger>
      </TabsList>
      <TabsContent value="people" className="pt-2">
        {people}
      </TabsContent>
      <TabsContent value="links" className="pt-2">
        <ShareLinksPanel target={{ kind: "FILE", fileId }} copyBlockedReason={copyBlockedReason} />
      </TabsContent>
      <TabsContent value="email" className="pt-2">
        <ShareEmailPanel
          target={{ kind: "FILE", fileId }}
          initialEmail={inviteEmail}
          onSent={() => setTab("links")}
          blockedReason={copyBlockedReason}
        />
      </TabsContent>
    </Tabs>
  );
}

interface FileShareDialogProps extends FileShareTabsProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}

export function FileShareDialog({ isOpen, onOpenChange, ...props }: FileShareDialogProps) {
  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl max-h-[85dvh] overflow-y-auto">
        <DialogHeader className="border-b pb-3 mb-4">
          <DialogTitle className="text-base font-semibold flex items-center gap-2 min-w-0">
            <Share2 className="size-4 shrink-0 text-primary" />
            <span className="truncate">Share: {props.file.displayName}</span>
          </DialogTitle>
        </DialogHeader>
        <FileShareTabs {...props} />
      </DialogContent>
    </Dialog>
  );
}
