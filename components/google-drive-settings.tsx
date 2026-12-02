"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Unplug } from "lucide-react";
import { authClient } from "@/lib/auth-client";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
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
  disconnectGoogleDrive,
  getDriveStatus,
  retryFailedDriveSyncs,
  type DriveStatus,
} from "@/actions/google-drive";
import { unwrap } from "@/lib/result";

/** Google Drive connection (consent) card. Renders nothing when not configured. */
export function GoogleDriveSettings() {
  const [status, setStatus] = useState<DriveStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [removeCopies, setRemoveCopies] = useState(false);

  const load = useCallback(() => {
    getDriveStatus().then(unwrap).then(setStatus).catch(() => setStatus(null));
  }, []);

  useEffect(() => {
    load();
    // Result of the Google consent round-trip (see callback URLs below).
    const params = new URLSearchParams(window.location.search);
    const result = params.get("drive");
    if (result) {
      if (result === "connected") toast.success("Google Drive connected");
      else toast.error("Google Drive was not connected. Please try again.");
      params.delete("drive");
      params.delete("error");
      const qs = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
    }
  }, [load]);

  if (!status?.enabled) return null;

  const connect = async () => {
    setBusy(true);
    const { error } = await authClient.linkSocial({
      provider: "google",
      callbackURL: "/settings?drive=connected",
      errorCallbackURL: "/settings?drive=error",
    });
    // On success the browser is redirected to Google; only errors return here.
    if (error) {
      toast.error(error.message || "Could not start Google sign-in");
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      const res = unwrap(await disconnectGoogleDrive({ removeCopies }));
      toast.success(
        removeCopies
          ? `Google Drive disconnected. ${res.removed} cop${res.removed === 1 ? "y" : "ies"} removed from Drive${res.failed ? `, ${res.failed} could not be removed` : ""}.`
          : "Google Drive disconnected. Existing copies stay in your Drive.",
      );
      setDisconnectOpen(false);
      setRemoveCopies(false);
      load();
    } catch (err: any) {
      toast.error(err?.message || "Failed to disconnect Google Drive");
    } finally {
      setBusy(false);
    }
  };

  const retry = async () => {
    setBusy(true);
    try {
      const { queued } = unwrap(await retryFailedDriveSyncs());
      toast.success(`Retrying ${queued} file${queued === 1 ? "" : "s"}`);
      load();
    } catch (err: any) {
      toast.error(err?.message || "Failed to retry");
    } finally {
      setBusy(false);
    }
  };

  const healthy = status.connected && !status.scopeMissing;

  return (
    <Card className="border shadow-xs">
      <CardHeader className="px-4 pt-5 pb-3 sm:px-6">
        <CardTitle className="text-sm font-semibold flex items-center gap-2">
          Google Drive
          {healthy ? (
            <Badge variant="secondary" className="gap-1 text-xs">
              <CheckCircle2 className="size-3" /> Connected
            </Badge>
          ) : status.scopeMissing ? (
            <Badge variant="destructive" className="text-xs">Permission missing</Badge>
          ) : (
            <Badge variant="outline" className="text-xs">Not connected</Badge>
          )}
        </CardTitle>
        <CardDescription className="text-xs">
          Mirror your files to your own Google Drive and share them from there. Anticloud can
          only see files it puts in your Drive (an &quot;Anticloud&quot; folder), never the rest of it.
          Renames, moves, new versions and deletions are kept in sync.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 px-4 pt-0 pb-5 sm:px-6">
        {status.scopeMissing && (
          <p className="flex items-start gap-1.5 text-xs text-destructive">
            <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />
            Drive access was not granted on Google&apos;s consent screen. Reconnect and allow
            &quot;See, edit, create and delete only the specific Google Drive files you use with this app&quot;.
          </p>
        )}
        {status.connected && (
          <p className="text-xs text-muted-foreground">
            {status.linkedFiles} file{status.linkedFiles === 1 ? "" : "s"} linked
            {status.failedFiles > 0 && (
              <span className="text-destructive"> · {status.failedFiles} failed to sync</span>
            )}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {!healthy && (
            <Button size="sm" onClick={connect} disabled={busy}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : status.connected ? "Reconnect" : "Connect Google Drive"}
            </Button>
          )}
          {healthy && status.failedFiles > 0 && (
            <Button size="sm" variant="outline" onClick={retry} disabled={busy}>
              <RefreshCw className="size-3.5" /> Retry failed
            </Button>
          )}
          {status.connected && (
            <Button size="sm" variant="outline" onClick={() => setDisconnectOpen(true)} disabled={busy}>
              <Unplug className="size-3.5" /> Disconnect
            </Button>
          )}
        </div>
      </CardContent>

      <AlertDialog open={disconnectOpen} onOpenChange={(o) => !busy && setDisconnectOpen(o)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Google Drive?</AlertDialogTitle>
            <AlertDialogDescription>
              Anticloud stops syncing and its access to your Google account is revoked. Your files
              in Anticloud are not affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {status.linkedFiles > 0 && (
            <div className="flex items-center gap-2">
              <Checkbox
                id="drive-remove-copies"
                checked={removeCopies}
                onCheckedChange={(v) => setRemoveCopies(!!v)}
                disabled={busy}
              />
              <Label htmlFor="drive-remove-copies" className="text-xs font-normal">
                Also delete the {status.linkedFiles} linked cop{status.linkedFiles === 1 ? "y" : "ies"} from my Google Drive
              </Label>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                disconnect();
              }}
              disabled={busy}
            >
              {busy ? <Loader2 className="size-4 animate-spin" /> : "Disconnect"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
