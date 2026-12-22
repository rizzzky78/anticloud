"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  Unlink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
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
  getFileDriveState,
  linkFileToDrive,
  retryDriveSync,
  setDriveSharing,
  unlinkFileFromDrive,
  type FileDriveState,
} from "@/actions/google-drive";
import { errorMessage, unwrap } from "@/lib/result";

const POLL_MS = 3000;

/**
 * Google Drive mirror of one file. `version` and `name` re-trigger a fetch so
 * the panel picks up the resync after a replace or rename.
 */
export function FileDrivePanel({ fileId, version, name }: { fileId: string; version: number; name: string }) {
  const [state, setState] = useState<FileDriveState | null>(null);
  const [busy, setBusy] = useState(false);
  const [publicLink, setPublicLink] = useState(false);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [removeCopy, setRemoveCopy] = useState(true);
  const [copied, setCopied] = useState(false);

  const load = useCallback(
    () => getFileDriveState({ fileId }).then(unwrap).then(setState).catch(() => setState(null)),
    [fileId],
  );

  useEffect(() => {
    load();
  }, [load, version, name]);

  // Follow the worker while a sync is in flight.
  const pending = state?.link?.mine && state.link.status === "PENDING";
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [pending, load]);

  if (!state?.enabled) return null;
  const { link } = state;
  // Nothing to show to viewers of an unlinked or privately mirrored file.
  if (!link && !state.canLink) return null;
  if (link && !link.mine && !link.webViewLink) return null;

  const run = async (fn: () => Promise<unknown>, success?: string) => {
    setBusy(true);
    try {
      await fn();
      if (success) toast.success(success);
      await load();
    } catch (err) {
      toast.error(errorMessage(err, "Google Drive request failed"));
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    if (!link?.webViewLink) return;
    try {
      await navigator.clipboard.writeText(link.webViewLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Could not copy the link");
    }
  };

  const header = (
    <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
      Google Drive
      {link?.mine && link.status === "SYNCED" && (
        <Badge variant="secondary" className="gap-1 text-[10px] normal-case tracking-normal">
          <CheckCircle2 className="size-3" /> Synced
        </Badge>
      )}
      {link?.mine && link.status === "PENDING" && (
        <Badge variant="outline" className="gap-1 text-[10px] normal-case tracking-normal">
          <Loader2 className="size-3 animate-spin" /> Syncing
        </Badge>
      )}
      {link?.mine && link.status === "ERROR" && (
        <Badge variant="destructive" className="text-[10px] normal-case tracking-normal">Sync failed</Badge>
      )}
    </p>
  );

  // ── Not linked yet (owner) ──
  if (!link) {
    return (
      <div className="space-y-3 rounded-lg border p-4">
        {header}
        {!state.connected ? (
          <p className="text-xs text-muted-foreground">
            <Link href="/settings" className="text-primary hover:underline">
              Connect Google Drive
            </Link>{" "}
            in Settings to mirror this file to your Drive.
          </p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              Keep a synced copy in your Google Drive. Changes made here are applied there.
            </p>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="drive-public" className="text-xs font-normal">
                Anyone with the link can view
              </Label>
              <Switch
                id="drive-public"
                checked={publicLink}
                onCheckedChange={setPublicLink}
                disabled={busy || state.hasPassword}
              />
            </div>
            {state.hasPassword && (
              <p className="text-[11px] text-muted-foreground">
                Password-protected files can only be shared privately on Drive.
              </p>
            )}
            <Button
              size="sm"
              className="w-full"
              disabled={busy}
              onClick={() =>
                run(
                  () => linkFileToDrive({ fileId, sharing: publicLink && !state.hasPassword ? "PUBLIC" : "PRIVATE" }).then(unwrap),
                  "Uploading to Google Drive…",
                )
              }
            >
              {busy ? <Loader2 className="size-4 animate-spin" /> : "Link to Google Drive"}
            </Button>
          </>
        )}
      </div>
    );
  }

  // ── Linked ──
  return (
    <div className="space-y-3 rounded-lg border p-4">
      {header}

      {link.mine && link.status === "ERROR" && link.lastError && (
        <p className="flex items-start gap-1.5 text-xs text-destructive break-words">
          <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />
          {link.lastError}
        </p>
      )}

      {link.webViewLink && (
        <div className="flex gap-2">
          <Button size="sm" variant="outline" className="flex-1" asChild>
            <a href={link.webViewLink} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="size-3.5" /> Open in Drive
            </a>
          </Button>
          {link.sharing === "PUBLIC" && (
            <Button size="icon" variant="outline" className="size-8" onClick={copyLink} title="Copy Drive link">
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            </Button>
          )}
        </div>
      )}

      {link.mine && (
        <>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="drive-sharing" className="text-xs font-normal">
              Anyone with the link can view
            </Label>
            <Switch
              id="drive-sharing"
              checked={link.sharing === "PUBLIC"}
              onCheckedChange={(on) =>
                run(
                  () => setDriveSharing({ fileId, sharing: on ? "PUBLIC" : "PRIVATE" }).then(unwrap),
                  on ? "Drive copy is now shared by link" : "Drive copy is now private",
                )
              }
              disabled={busy || (state.hasPassword && link.sharing !== "PUBLIC")}
            />
          </div>
          {link.syncedAt && (
            <p className="text-[11px] text-muted-foreground">
              Last synced {new Date(link.syncedAt).toLocaleString()}
            </p>
          )}
          <div className="flex gap-2">
            {link.status === "ERROR" && (
              <Button
                size="sm"
                variant="outline"
                className="flex-1"
                disabled={busy}
                onClick={() => run(() => retryDriveSync({ fileId }).then(unwrap), "Retrying sync")}
              >
                <RefreshCw className="size-3.5" /> Retry
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="flex-1 text-muted-foreground"
              disabled={busy}
              onClick={() => setUnlinkOpen(true)}
            >
              <Unlink className="size-3.5" /> Unlink
            </Button>
          </div>

          <AlertDialog open={unlinkOpen} onOpenChange={(o) => !busy && setUnlinkOpen(o)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Unlink from Google Drive?</AlertDialogTitle>
                <AlertDialogDescription>
                  Changes to this file will no longer be synced to your Drive.
                </AlertDialogDescription>
              </AlertDialogHeader>
              {link.webViewLink && (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="drive-remove-copy"
                    checked={removeCopy}
                    onCheckedChange={(v) => setRemoveCopy(!!v)}
                    disabled={busy}
                  />
                  <Label htmlFor="drive-remove-copy" className="text-xs font-normal">
                    Also delete the copy from my Google Drive
                  </Label>
                </div>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={(e) => {
                    e.preventDefault();
                    run(
                      () => unlinkFileFromDrive({ fileId, removeCopy: removeCopy && !!link.webViewLink }).then(unwrap),
                      "Unlinked from Google Drive",
                    ).then(() => setUnlinkOpen(false));
                  }}
                  disabled={busy}
                >
                  {busy ? <Loader2 className="size-4 animate-spin" /> : "Unlink"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </div>
  );
}
