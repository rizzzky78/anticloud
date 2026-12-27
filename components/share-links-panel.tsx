"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import {
  Activity,
  Check,
  Copy,
  Download,
  Eye,
  KeyRound,
  Link2,
  Loader2,
  Mail,
  MoreHorizontal,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  Send,
  Share,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatBytes, formatDate, formatRelativeDate } from "@/lib/format";
import {
  createShareLink,
  getShareLinkActivity,
  listShareLinks,
  regenerateShareLink,
  resendShareEmail,
  revokeShareLink,
  updateShareLink,
  type ShareActivityItem,
  type ShareLinkItem,
} from "@/actions/share-links";
import { errorMessage, unwrap } from "@/lib/result";
import {
  LinkControlsFields,
  controlsToPayload,
  emptyControls,
  type LinkControlsState,
  type LinkKind,
} from "@/components/share-link-controls";
import { ShareLinkQrDialog, nativeShare, useCanShare, useCopy } from "@/components/share-link-qr";
import { ScanBlockedAction } from "@/components/scan-status-badge";

export type ShareLinkTarget =
  | { kind: "FILE"; fileId: string }
  | { kind: "FOLDER" | "REQUEST"; folderPath: string };

function linkStatus(link: ShareLinkItem): { label: string; active: boolean } {
  if (link.revokedAt) return { label: "Revoked", active: false };
  if (link.expiresAt && new Date(link.expiresAt).getTime() <= Date.now()) {
    return { label: "Expired", active: false };
  }
  const used =
    link.kind === "REQUEST"
      ? link.maxUploads !== null && link.uploadCount >= link.maxUploads
      : (link.maxViews !== null && link.viewCount >= link.maxViews) ||
        (link.kind === "FILE" &&
          link.allowDownload &&
          link.maxDownloads !== null &&
          link.downloadCount >= link.maxDownloads);
  return used ? { label: "Used up", active: false } : { label: "Active", active: true };
}

function counter(n: number, max: number | null, noun: string) {
  return `${n}${max !== null ? ` / ${max}` : ""} ${noun}${n === 1 && max === null ? "" : "s"}`;
}

function linkTitle(link: ShareLinkItem) {
  return link.label || link.recipientEmail || (link.kind === "REQUEST" ? "File request" : "Share link");
}

function editState(link: ShareLinkItem): LinkControlsState {
  return {
    ...emptyControls(link.kind),
    label: link.label ?? "",
    expiry: "keep",
    maxViews: link.maxViews?.toString() ?? "",
    maxDownloads: link.maxDownloads?.toString() ?? "",
    allowDownload: link.allowDownload,
    maxUploads: link.maxUploads?.toString() ?? "",
    maxUploadMb: link.maxUploadBytes ? String(Math.round(Number(link.maxUploadBytes) / 1048576)) : "",
    allowedTypes: link.allowedExtensions.join(", "),
  };
}

const EVENT_LABEL: Record<ShareActivityItem["event"], { label: string; Icon: typeof Eye }> = {
  VIEW: { label: "Opened", Icon: Eye },
  DOWNLOAD: { label: "Downloaded", Icon: Download },
  UPLOAD: { label: "Uploaded", Icon: Upload },
};

function ActivityList({ linkId }: { linkId: string }) {
  const [items, setItems] = useState<ShareActivityItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    getShareLinkActivity({ linkId }).then(unwrap)
      .then(setItems)
      .catch(() => setFailed(true));
  }, [linkId]);

  if (failed) {
    return (
      <p className="py-2 text-xs text-destructive" role="alert">
        Activity could not be loaded. Close and open it to try again.
      </p>
    );
  }

  if (items === null) {
    return (
      <p className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" /> Loading activity…
      </p>
    );
  }
  if (items.length === 0) return <p className="py-2 text-xs text-muted-foreground">No activity yet.</p>;
  return (
    <ScrollArea className="max-h-56">
    <ul className="space-y-1.5 py-2">
      {items.map((a) => {
        const { label, Icon } = EVENT_LABEL[a.event];
        return (
          <li key={a.id} className="flex items-start gap-2 text-xs">
            <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="font-medium">{label}</span>
              {a.detail ? <span className="break-words"> · {a.detail}</span> : null}
              <span className="block text-muted-foreground">
                {[a.userAgent, a.ip].filter(Boolean).join(" · ") || "Unknown client"}
              </span>
            </span>
            <span className="shrink-0 text-muted-foreground" title={new Date(a.createdAt).toLocaleString()}>
              {formatRelativeDate(a.createdAt)}
            </span>
          </li>
        );
      })}
    </ul>
    </ScrollArea>
  );
}

interface ShareLinksPanelProps {
  target: ShareLinkTarget;
  /** Bump to reload (e.g. after links were emailed from another tab). */
  refreshKey?: number;
  /** Set while the antivirus gate blocks the file: new links and copying are disabled. */
  copyBlockedReason?: string | null;
}

/**
 * Create and manage public links for a file, a folder, or file requests into
 * a folder: expiry, password, open/download caps, view-only, QR, copy, native
 * share, edit, regenerate, revoke and per-link activity.
 */
export function ShareLinksPanel({ target, refreshKey = 0, copyBlockedReason = null }: ShareLinksPanelProps) {
  const kind: LinkKind = target.kind;
  const [links, setLinks] = useState<ShareLinkItem[] | null>(null);
  const [form, setForm] = useState<LinkControlsState>(() => emptyControls(kind));
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ShareLinkItem | null>(null);
  const [editForm, setEditForm] = useState<LinkControlsState>(() => emptyControls(kind));
  const [revokeTarget, setRevokeTarget] = useState<ShareLinkItem | null>(null);
  const [regenTarget, setRegenTarget] = useState<ShareLinkItem | null>(null);
  const [qrLink, setQrLink] = useState<ShareLinkItem | null>(null);
  const [activityId, setActivityId] = useState<string | null>(null);
  const [copied, copy] = useCopy();
  const canShare = useCanShare();
  const [isPending, startTransition] = useTransition();

  const targetKey = target.kind === "FILE" ? target.fileId : `${target.kind}:${target.folderPath}`;
  const load = useCallback(
    () =>
      listShareLinks(
        target.kind === "FILE"
          ? { fileId: target.fileId }
          : { folderPath: target.folderPath, kind: target.kind },
      )
        .then((result) => setLinks(unwrap(result)))
        .catch((err: unknown) => {
          toast.error(errorMessage(err, "Failed to load links"));
          setLinks([]);
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetKey],
  );

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const replace = (link: ShareLinkItem) =>
    setLinks((prev) => (prev ?? []).map((l) => (l.id === link.id ? link : l)));

  const run = (fn: () => Promise<void>, fallback: string) =>
    startTransition(async () => {
      try {
        await fn();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : fallback);
      }
    });

  const handleCreate = () =>
    run(async () => {
      const payload = controlsToPayload(form, kind);
      const link = unwrap(await createShareLink(
        target.kind === "FILE"
          ? { ...payload, kind: "FILE", fileId: target.fileId }
          : { ...payload, kind: target.kind, folderPath: target.folderPath },
      ));
      setLinks((prev) => [link, ...(prev ?? [])]);
      setForm(emptyControls(kind));
      setShowForm(false);
      const isCopied = await copy(link.id, link.url);
      const created = kind === "REQUEST" ? "Upload link created" : "Link created";
      toast.success(isCopied ? `${created} and copied` : created);
    }, "Failed to create link");

  const handleEdit = () =>
    run(async () => {
      if (!editing) return;
      const link = unwrap(await updateShareLink({
        linkId: editing.id,
        ...controlsToPayload(editForm, editing.kind, true),
      }));
      replace(link);
      setEditing(null);
      toast.success("Link updated");
    }, "Failed to update link");

  const handleRegenerate = () =>
    run(async () => {
      if (!regenTarget) return;
      const link = unwrap(await regenerateShareLink({ linkId: regenTarget.id }));
      replace(link);
      setRegenTarget(null);
      const isCopied = await copy(link.id, link.url);
      const created = `New address created${isCopied ? " and copied" : ""}. The old one no longer works.`;
      const status = linkStatus(link);
      if (status.active) toast.success(created);
      else {
        toast.warning(created, {
          description: `The link is still ${status.label.toLowerCase()}: change its limits under "Edit settings" so people can open it.`,
        });
      }
    }, "Failed to regenerate link");

  const handleRevoke = () =>
    run(async () => {
      if (!revokeTarget) return;
      unwrap(await revokeShareLink({ linkId: revokeTarget.id }));
      setRevokeTarget(null);
      toast.success("Link revoked");
      await load();
    }, "Failed to revoke link");

  const handleResend = (link: ShareLinkItem) =>
    run(async () => {
      unwrap(await resendShareEmail({ linkId: link.id }));
      toast.success(`Email sent again to ${link.recipientEmail}`);
    }, "Failed to send email");

  const intro =
    kind === "REQUEST"
      ? "Anyone with an upload link can send files into this folder without an account. They cannot see what is already there."
      : kind === "FOLDER"
        ? "Anyone with the link can browse this folder and everything in it without an account."
        : "Anyone with the link can view this file without an account.";

  return (
    <div className="space-y-4">
      <div className="space-y-3 rounded-xl border bg-card p-4 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <h4 className="flex items-center gap-2 text-sm font-semibold">
              {kind === "REQUEST" ? (
                <Upload className="size-4 text-primary" />
              ) : (
                <Link2 className="size-4 text-primary" />
              )}
              {kind === "REQUEST" ? "Request files" : "Share by link"}
            </h4>
            <p className="text-xs text-muted-foreground">{intro}</p>
          </div>
          {!showForm && (
            <ScanBlockedAction reason={copyBlockedReason}>
              <Button size="sm" onClick={() => setShowForm(true)} disabled={isPending || !!copyBlockedReason}>
                <Plus className="mr-1.5 size-4" /> New link
              </Button>
            </ScanBlockedAction>
          )}
        </div>
        {showForm && (
          <>
            <LinkControlsFields
              kind={kind}
              state={form}
              onChange={setForm}
              disabled={isPending}
              idPrefix={`new-${kind.toLowerCase()}`}
            />
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button variant="ghost" onClick={() => setShowForm(false)} disabled={isPending}>
                Cancel
              </Button>
              <Button onClick={handleCreate} disabled={isPending}>
                {isPending ? (
                  <Loader2 className="mr-2 size-4 animate-spin" />
                ) : (
                  <Link2 className="mr-2 size-4" />
                )}
                Create &amp; copy link
              </Button>
            </div>
          </>
        )}
      </div>

      {links === null ? (
        <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Loading links…
        </div>
      ) : links.length > 0 ? (
        <ScrollArea className="max-h-[28rem] rounded-xl border">
        <ul className="divide-y">
          {links.map((link) => {
            const status = linkStatus(link);
            return (
              <li key={link.id} className="space-y-2 p-3.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-xs font-semibold">{linkTitle(link)}</span>
                      <Badge variant={status.active ? "secondary" : "outline"} className="text-[10px]">
                        {status.label}
                      </Badge>
                      {link.recipientEmail && (
                        <Badge variant="outline" className="gap-1 text-[10px]">
                          <Mail className="size-3" /> Email
                        </Badge>
                      )}
                      {link.requireOtp && (
                        <Badge variant="outline" className="gap-1 text-[10px]">
                          <ShieldCheck className="size-3" /> Code
                        </Badge>
                      )}
                      {link.hasPassword && (
                        <Badge variant="outline" className="gap-1 text-[10px]">
                          <KeyRound className="size-3" /> Password
                        </Badge>
                      )}
                      {link.kind !== "REQUEST" && !link.allowDownload && (
                        <Badge variant="outline" className="gap-1 text-[10px]">
                          <Eye className="size-3" /> View only
                        </Badge>
                      )}
                    </div>
                    {status.active && (
                      <p className="truncate font-mono text-[10px] text-muted-foreground">{link.url}</p>
                    )}
                    <p className="text-[10px] text-muted-foreground">
                      {link.kind === "REQUEST"
                        ? [
                            counter(link.uploadCount, link.maxUploads, "upload"),
                            link.maxUploadBytes ? `≤ ${formatBytes(link.maxUploadBytes)} each` : null,
                            link.allowedExtensions.length ? link.allowedExtensions.join(", ") : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : `${counter(link.viewCount, link.maxViews, "open")} · ${counter(link.downloadCount, link.maxDownloads, "download")}`}
                      {link.lastAccessAt ? ` · last used ${formatRelativeDate(link.lastAccessAt)}` : ""}
                      {link.expiresAt ? ` · expires ${formatDate(link.expiresAt)}` : ""}
                      {` · created ${formatRelativeDate(link.createdAt)}`}
                      {link.createdBy ? ` by ${link.createdBy}` : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center">
                    {status.active && copyBlockedReason && (
                      <ScanBlockedAction reason={copyBlockedReason}>
                        <Button variant="ghost" size="icon" className="size-9" disabled aria-label="Copy link">
                          <Copy className="size-4" />
                        </Button>
                      </ScanBlockedAction>
                    )}
                    {status.active && !copyBlockedReason && (
                      <>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-9"
                          onClick={() => copy(link.id, link.url)}
                          aria-label="Copy link"
                          title="Copy link"
                        >
                          {copied === link.id ? <Check className="size-4" /> : <Copy className="size-4" />}
                        </Button>
                        {canShare ? (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-9"
                            onClick={() => nativeShare(link.url, linkTitle(link))}
                            aria-label="Share link"
                            title="Share"
                          >
                            <Share className="size-4" />
                          </Button>
                        ) : (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-9"
                            onClick={() => setQrLink(link)}
                            aria-label="Show QR code"
                            title="QR code"
                          >
                            <QrCode className="size-4" />
                          </Button>
                        )}
                      </>
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" className="size-9" aria-label="More link actions">
                          <MoreHorizontal className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {status.active && canShare && (
                          <DropdownMenuItem onSelect={() => setQrLink(link)}>
                            <QrCode /> QR code
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          onSelect={() => setActivityId((id) => (id === link.id ? null : link.id))}
                        >
                          <Activity />
                          {activityId === link.id ? "Hide activity" : "Activity"}
                        </DropdownMenuItem>
                        {!link.revokedAt && (
                          <>
                            <DropdownMenuItem
                              onSelect={() => {
                                setEditForm(editState(link));
                                setEditing(link);
                              }}
                            >
                              <Pencil /> Edit settings
                            </DropdownMenuItem>
                            {link.recipientEmail && status.active && (
                              <DropdownMenuItem onSelect={() => handleResend(link)}>
                                <Send /> Resend email
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem onSelect={() => setRegenTarget(link)}>
                              <RefreshCw /> Regenerate link
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              onSelect={() => setRevokeTarget(link)}
                            >
                              <Trash2 /> Revoke
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
                {activityId === link.id && (
                  <div className="rounded-lg border bg-muted/30 px-3">
                    <ActivityList linkId={link.id} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        </ScrollArea>
      ) : null}

      <ShareLinkQrDialog
        url={qrLink?.url ?? null}
        title={qrLink ? linkTitle(qrLink) : ""}
        onOpenChange={(open) => !open && setQrLink(null)}
      />

      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit link settings</DialogTitle>
          </DialogHeader>
          {editing && (
            <LinkControlsFields
              kind={editing.kind}
              state={editForm}
              onChange={setEditForm}
              disabled={isPending}
              editing={{ hasPassword: editing.hasPassword }}
              idPrefix="edit-link"
            />
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditing(null)} disabled={isPending}>
              Cancel
            </Button>
            <Button onClick={handleEdit} disabled={isPending}>
              {isPending && <Loader2 className="mr-2 size-4 animate-spin" />} Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!regenTarget} onOpenChange={(open) => !open && setRegenTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Regenerate this link?</AlertDialogTitle>
            <AlertDialogDescription>
              A new address replaces the current one of{" "}
              <span className="font-medium break-all text-foreground">
                {regenTarget ? linkTitle(regenTarget) : ""}
              </span>
              {regenTarget?.createdAt ? `, created ${formatDate(regenTarget.createdAt)}` : ""}. Anyone using the old link, including
              browsers that already opened it, loses access. Settings and activity are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                handleRegenerate();
              }}
              disabled={isPending}
            >
              {isPending ? "Regenerating…" : "Regenerate"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!revokeTarget} onOpenChange={(open) => !open && setRevokeTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke this link?</AlertDialogTitle>
            <AlertDialogDescription>
              Anyone using{" "}
              <span className="font-medium break-all text-foreground">
                {revokeTarget ? linkTitle(revokeTarget) : ""}
              </span>
              {revokeTarget?.createdAt ? ` (created ${formatDate(revokeTarget.createdAt)})` : ""} will
              lose access immediately. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(e) => {
                e.preventDefault();
                handleRevoke();
              }}
              disabled={isPending}
            >
              {isPending ? "Revoking…" : "Revoke link"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
