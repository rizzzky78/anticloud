"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Loader2, Plug, RefreshCw, Unplug } from "lucide-react";
import { authClient } from "@/lib/auth-client";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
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
import { errorMessage, unwrap } from "@/lib/result";

/** Same card treatment as the rest of the settings page. */
const CARD_CLASS = "border border-border/80 shadow-xs";

/**
 * Google Drive connection (consent) card. Shows an explanatory empty state
 * when the server has no Google credentials configured.
 */
export function GoogleDriveSettings() {
  const [status, setStatus] = useState<DriveStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [removeCopies, setRemoveCopies] = useState(false);

  const load = useCallback(() => {
    getDriveStatus()
      .then(unwrap)
      .then(setStatus)
      .catch((err: unknown) => {
        console.error("Failed to load the Google Drive status", err);
        setStatus(null);
      })
      .finally(() => setLoaded(true));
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
      // Stay on the Integrations section once the result param is gone.
      if (!params.has("tab")) params.set("tab", "integrations");
      const qs = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
    }
  }, [load]);

  if (!loaded) {
    return (
      <Card size="sm" className={CARD_CLASS} role="status" aria-label="Loading integrations">
        <CardHeader>
          <Skeleton className="h-5 w-32 rounded-md" />
          <Skeleton className="h-4 w-full max-w-md rounded-md" />
        </CardHeader>
        <CardContent>
          <Skeleton className="h-9 w-44 rounded-full" />
        </CardContent>
      </Card>
    );
  }

  if (!status) {
    return (
      <Card size="sm" className={CARD_CLASS} role="alert">
        <CardHeader>
          <CardTitle>Google Drive</CardTitle>
          <CardDescription>
            The status of the connection could not be loaded. Nothing was changed.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" size="sm" onClick={load}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!status.enabled) {
    return (
      <Card size="sm" className={`${CARD_CLASS} py-0`}>
        <Empty className="p-8 sm:p-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Plug />
            </EmptyMedia>
            <EmptyTitle>No integrations available</EmptyTitle>
            <EmptyDescription>
              Google Drive sync hasn&apos;t been set up on this server. Ask an
              administrator to configure it.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </Card>
    );
  }

  const connect = async () => {
    setBusy(true);
    const { error } = await authClient.linkSocial({
      provider: "google",
      callbackURL: "/settings?tab=integrations&drive=connected",
      errorCallbackURL: "/settings?tab=integrations&drive=error",
    });
    // On success the browser is redirected to Google; only errors return here.
    if (error) {
      toast.error(errorMessage(error, "Could not start Google sign-in"));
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
    } catch (err) {
      toast.error(errorMessage(err, "Failed to disconnect Google Drive"));
    } finally {
      setBusy(false);
    }
  };

  const retry = async () => {
    setBusy(true);
    try {
      const { queued } = unwrap(await retryFailedDriveSyncs());
      if (queued > 0) toast.success(`Retrying ${queued} file${queued === 1 ? "" : "s"}`);
      else toast.info("Every failed file is already waiting for its next try");
      load();
    } catch (err) {
      toast.error(errorMessage(err, "Failed to retry"));
    } finally {
      setBusy(false);
    }
  };

  const healthy = status.connected && !status.scopeMissing;

  return (
    <Card size="sm" className={CARD_CLASS}>
      <CardHeader>
        <CardTitle className="text-base">
          <h3>Google Drive</h3>
        </CardTitle>
        <CardDescription>
          Mirror your files to your own Google Drive and share them from there. Anticloud can
          only see files it puts in your Drive (an &quot;Anticloud&quot; folder), never the rest of it.
          Renames, moves, new versions and deletions are kept in sync.
        </CardDescription>
        <CardAction>
          {healthy ? (
            <Badge variant="secondary" className="gap-1 text-xs">
              <CheckCircle2 className="size-3" /> Connected
            </Badge>
          ) : status.scopeMissing ? (
            <Badge variant="destructive" className="text-xs">Permission missing</Badge>
          ) : (
            <Badge variant="outline" className="text-xs">Not connected</Badge>
          )}
        </CardAction>
      </CardHeader>
      {(status.scopeMissing || status.connected) && (
        <CardContent className="flex flex-col gap-3">
          {status.scopeMissing && (
            <p role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
              <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />
              Drive access was not granted on Google&apos;s consent screen. Reconnect and allow
              &quot;See, edit, create and delete only the specific Google Drive files you use with this app&quot;.
            </p>
          )}
          {status.connected && (
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border/80 bg-border/80 @xl/main:max-w-sm">
              <div className="flex flex-col gap-0.5 bg-card px-3.5 py-2.5">
                <dt className="text-xs text-muted-foreground">Linked files</dt>
                <dd className="text-base font-semibold tabular-nums">{status.linkedFiles}</dd>
              </div>
              <div className="flex flex-col gap-0.5 bg-card px-3.5 py-2.5">
                <dt className="text-xs text-muted-foreground">Failed to sync</dt>
                <dd
                  className={`text-base font-semibold tabular-nums ${status.failedFiles > 0 ? "text-destructive" : ""}`}
                >
                  {status.failedFiles}
                </dd>
              </div>
            </dl>
          )}
        </CardContent>
      )}
      <CardFooter className="flex-wrap justify-end gap-2 border-t border-border/80">
        {status.connected && (
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive max-sm:h-10"
            onClick={() => setDisconnectOpen(true)}
            disabled={busy}
          >
            <Unplug className="size-3.5" /> Disconnect
          </Button>
        )}
        {healthy && status.failedFiles > 0 && (
          <Button size="sm" variant="outline" className="max-sm:h-10" onClick={retry} disabled={busy}>
            <RefreshCw className="size-3.5" /> Retry failed
          </Button>
        )}
        {!healthy && (
          <Button size="sm" className="max-sm:h-10" onClick={connect} disabled={busy}>
            {busy ? <Loader2 className="size-4 animate-spin" /> : status.connected ? "Reconnect" : "Connect Google Drive"}
          </Button>
        )}
      </CardFooter>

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
