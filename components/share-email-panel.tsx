"use client";

import { useEffect, useState, useTransition } from "react";
import { Loader2, Mail, Send, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { getShareEmailEnabled, shareByEmail } from "@/actions/share-links";
import { unwrap } from "@/lib/result";
import { ScanBlockedAction } from "@/components/scan-status-badge";
import { useChanged } from "@/hooks/use-changed";
import {
  LinkControlsFields,
  controlsToPayload,
  emptyControls,
  type LinkControlsState,
  type LinkKind,
} from "@/components/share-link-controls";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_RECIPIENTS = 20;

export type ShareEmailTarget = { kind: "FILE"; fileId: string } | { kind: "FOLDER"; folderPath: string };

function tooMany(extra: number) {
  return `Send to at most ${MAX_RECIPIENTS} people at a time: ${extra} too many`;
}

const OPEN_PRESETS = [
  { value: "1", label: "Once (single use)" },
  { value: "3", label: "3 times" },
  { value: "10", label: "10 times" },
  { value: "", label: "Unlimited until it expires" },
];

interface ShareEmailPanelProps {
  target: ShareEmailTarget;
  /** Pre-fill a recipient (e.g. typed into the people search). */
  initialEmail?: string | null;
  /** Called with what was sent once every address got its mail. */
  onSent?: (kind: LinkKind) => void;
  /** Set while the antivirus gate blocks the file: sending is disabled. */
  blockedReason?: string | null;
}

/** The pre-filled recipient as an address, or null when it is not one. */
function validEmail(raw: string | null | undefined): string | null {
  const email = raw?.trim().toLowerCase();
  return email && EMAIL_RE.test(email) ? email : null;
}

/**
 * Send personal magic links to any email address: one capped, trackable
 * link per recipient, optionally guarded by a one-time code sent to the
 * same address. Folders can also be sent as upload requests.
 */
export function ShareEmailPanel({
  target,
  initialEmail,
  onSent,
  blockedReason = null,
}: ShareEmailPanelProps) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [mode, setMode] = useState<LinkKind>(target.kind);
  const prefilled = validEmail(initialEmail);
  const [recipients, setRecipients] = useState<string[]>(prefilled ? [prefilled] : []);
  const [draft, setDraft] = useState("");
  const [message, setMessage] = useState("");
  const [opens, setOpens] = useState("1");
  const [requireOtp, setRequireOtp] = useState(false);
  const [controls, setControls] = useState<LinkControlsState>(() => emptyControls(target.kind));
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    getShareEmailEnabled().then(unwrap)
      .then(setEnabled)
      .catch(() => setEnabled(false));
  }, []);

  if (useChanged(initialEmail) && prefilled && !recipients.includes(prefilled)) {
    setRecipients([...recipients, prefilled]);
  }

  const addDraft = (raw = draft) => {
    const parts = raw.split(/[\s,;]+/).map((p) => p.trim().toLowerCase()).filter(Boolean);
    const bad = parts.filter((p) => !EMAIL_RE.test(p) || p.length > 254);
    const good = parts.filter((p) => !bad.includes(p));
    const all = Array.from(new Set([...recipients, ...good]));
    const extra = all.slice(MAX_RECIPIENTS);
    setRecipients(all.slice(0, MAX_RECIPIENTS));
    setDraft([...bad, ...extra].join(", "));
    /** One toast per problem: leaving the field after Enter updates it instead of adding another. */
    if (bad.length) toast.error(`Not a valid email: ${bad.join(", ")}`, { id: "share-email-invalid" });
    if (extra.length) toast.error(tooMany(extra.length), { id: "share-email-limit" });
  };

  const switchMode = (next: LinkKind) => {
    setMode(next);
    setControls(emptyControls(next));
  };

  const send = () => {
    const pending = draft.trim();
    const list = pending
      ? Array.from(new Set([...recipients, ...pending.toLowerCase().split(/[\s,;]+/).filter(Boolean)]))
      : recipients;
    if (list.length === 0) {
      toast.error("Add at least one email address");
      return;
    }
    if (list.some((e) => !EMAIL_RE.test(e))) {
      addDraft(pending);
      return;
    }
    if (list.length > MAX_RECIPIENTS) {
      toast.error(tooMany(list.length - MAX_RECIPIENTS), { id: "share-email-limit" });
      return;
    }
    startTransition(async () => {
      try {
        const payload = controlsToPayload(
          { ...controls, maxViews: mode === "REQUEST" ? "" : opens },
          mode,
        );
        const link =
          target.kind === "FILE"
            ? { ...payload, kind: "FILE", fileId: target.fileId }
            : { ...payload, kind: mode, folderPath: target.folderPath };
        const res = unwrap(await shareByEmail({
          link,
          emails: list,
          message: message.trim() || undefined,
          requireOtp,
        }));
        if (res.sent.length) {
          toast.success(`Sent to ${res.sent.length} recipient${res.sent.length === 1 ? "" : "s"}`);
        }
        if (res.failed.length) {
          toast.error(`Could not send to ${res.failed.join(", ")}`, {
            description: res.failedReason ?? undefined,
          });
        }
        setRecipients(res.failed);
        setDraft("");
        /** With failed addresses the form stays open, so they can be corrected and resent. */
        if (res.sent.length && !res.failed.length) {
          setMessage("");
          onSent?.(mode);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to send");
      }
    });
  };

  if (enabled === null) {
    return (
      <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Loading…
      </div>
    );
  }
  if (!enabled) {
    return (
      <Alert>
        <Mail className="size-4" />
        <AlertTitle>Email is not set up</AlertTitle>
        <AlertDescription>
          Sending links by email needs an outgoing mail server. Ask an administrator to configure
          it, or create a link and send it yourself.
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-4 rounded-xl border bg-card p-4 shadow-xs">
      <div className="space-y-1">
        <h4 className="flex items-center gap-2 text-sm font-semibold">
          <Mail className="size-4 text-primary" /> Send by email
        </h4>
        <p className="text-xs text-muted-foreground">
          Each person gets their own private link, no account needed. You can track, edit and
          revoke each one under {mode === "REQUEST" ? "Requests" : "Links"}.
        </p>
      </div>

      {target.kind === "FOLDER" && (
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="What to send">
          {(["FOLDER", "REQUEST"] as const).map((m) => (
            <Button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              variant={mode === m ? "default" : "outline"}
              size="sm"
              onClick={() => switchMode(m)}
              disabled={isPending}
            >
              {m === "FOLDER" ? "Share the folder" : "Ask for files"}
            </Button>
          ))}
        </div>
      )}

      <div className="space-y-1.5">
        <Label htmlFor="share-email-to" className="text-xs">To</Label>
        {recipients.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {recipients.map((r) => (
              <Badge key={r} variant="secondary" className="gap-1 pr-1 font-normal">
                {r}
                <button
                  type="button"
                  className="rounded-sm p-0.5 hover:bg-muted"
                  onClick={() => setRecipients((prev) => prev.filter((x) => x !== r))}
                  aria-label={`Remove ${r}`}
                >
                  <X className="size-3" />
                </button>
              </Badge>
            ))}
          </div>
        )}
        <Input
          id="share-email-to"
          type="email"
          inputMode="email"
          autoComplete="off"
          multiple
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "," || e.key === ";") {
              e.preventDefault();
              addDraft();
            }
          }}
          onBlur={() => draft.trim() && addDraft()}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text");
            if (/[\s,;]/.test(text)) {
              e.preventDefault();
              addDraft(`${draft} ${text}`);
            }
          }}
          placeholder="name@example.com — press Enter to add more"
          disabled={isPending || (recipients.length >= MAX_RECIPIENTS && !draft)}
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="share-email-message" className="text-xs">Message (optional)</Label>
        <Textarea
          id="share-email-message"
          value={message}
          maxLength={1000}
          onChange={(e) => setMessage(e.target.value)}
          placeholder={mode === "REQUEST" ? "What should they upload?" : "Add a note"}
          rows={3}
          disabled={isPending}
        />
      </div>

      {mode !== "REQUEST" && (
        <div className="space-y-1.5">
          <Label className="text-xs">Each link can be opened</Label>
          <Select value={opens || "unlimited"} onValueChange={(v) => setOpens(v === "unlimited" ? "" : v)} disabled={isPending}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {OPEN_PRESETS.map((o) => (
                <SelectItem key={o.label} value={o.value || "unlimited"}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-[11px] text-muted-foreground">
            After opening, the link stays usable in that browser for 12 hours.
          </p>
        </div>
      )}

      <LinkControlsFields
        kind={mode}
        state={{ ...controls, maxViews: "" }}
        onChange={setControls}
        disabled={isPending}
        hideLabel={mode !== "REQUEST"}
        idPrefix="email-link"
        hideViewLimit
      />

      <label className="flex items-start gap-3 rounded-lg border p-3">
        <Switch checked={requireOtp} onCheckedChange={setRequireOtp} disabled={isPending} className="mt-0.5" />
        <span className="space-y-0.5">
          <span className="block text-sm font-medium">Verify with an emailed code</span>
          <span className="block text-xs text-muted-foreground">
            The recipient must enter a one-time code sent to their address, so a forwarded email
            alone is not enough.
          </span>
        </span>
      </label>

      <ScanBlockedAction reason={blockedReason}>
        <Button onClick={send} disabled={isPending || !!blockedReason} className="w-full sm:w-auto">
          {isPending ? <Loader2 className="mr-2 size-4 animate-spin" /> : <Send className="mr-2 size-4" />}
          Send {recipients.length > 1 ? `${recipients.length} links` : "link"}
        </Button>
      </ScanBlockedAction>
    </div>
  );
}
