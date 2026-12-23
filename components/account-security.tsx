"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import QRCode from "qrcode";
import {
  Copy,
  KeyRound,
  Laptop,
  Loader2,
  LogOut,
  ShieldCheck,
  ShieldOff,
  Smartphone,
} from "lucide-react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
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
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/responsive-dialog";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { formatRelativeDate } from "@/lib/format";
import { PASSWORD_MIN_LENGTH } from "@/lib/password-policy";

const MIN_PASSWORD = PASSWORD_MIN_LENGTH;

/** Same card treatment as the rest of the settings page. */
const CARD_CLASS = "border border-border/80 shadow-xs";

interface SessionRow {
  id: string;
  token: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: Date | string;
  expiresAt: Date | string;
}

function describeAgent(ua?: string | null): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /Android/.test(ua)
      ? "Android"
      : /iPhone|iPad/.test(ua)
        ? "iOS"
        : /Mac OS X/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "Unknown OS";
  return `${browser} on ${os}`;
}

function isMobile(ua?: string | null) {
  return !!ua && /Android|iPhone|iPad|Mobile/.test(ua);
}

// ─── Password ────────────────────────────────────────────────────────────────

function PasswordCard() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [revokeOthers, setRevokeOthers] = useState(true);
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next.length < MIN_PASSWORD) {
      toast.error(`New password must be at least ${MIN_PASSWORD} characters`);
      return;
    }
    if (next !== confirm) {
      toast.error("New passwords do not match");
      return;
    }
    setSaving(true);
    const { error } = await authClient.changePassword({
      currentPassword: current,
      newPassword: next,
      revokeOtherSessions: revokeOthers,
    });
    setSaving(false);
    if (error) {
      toast.error(error.message || "Failed to change password");
      return;
    }
    toast.success("Password changed");
    setCurrent("");
    setNext("");
    setConfirm("");
  };

  return (
    <Card size="sm" className={CARD_CLASS}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound aria-hidden className="size-4 text-primary" />
          <h3>Password</h3>
        </CardTitle>
        <CardDescription>Change the password you sign in with.</CardDescription>
      </CardHeader>
      <CardContent>
        <form id="change-password-form" onSubmit={submit}>
          <FieldGroup className="gap-5">
            <Field className="@xl/main:max-w-[calc(50%-0.625rem)]">
              <FieldLabel htmlFor="current-password">Current password</FieldLabel>
              <Input placeholder="Your current password"
                id="current-password"
                type="password"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                disabled={saving}
              />
            </Field>
            <div className="grid gap-5 @xl/main:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="new-password">New password</FieldLabel>
                <Input placeholder={`At least ${MIN_PASSWORD} characters`}
                  id="new-password"
                  type="password"
                  autoComplete="new-password"
                  value={next}
                  onChange={(e) => setNext(e.target.value)}
                  disabled={saving}
                  aria-describedby="new-password-hint"
                />
                <FieldDescription id="new-password-hint" className="text-xs">
                  At least {MIN_PASSWORD} characters.
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="confirm-password">Confirm new password</FieldLabel>
                <Input placeholder="Type the new password again"
                  id="confirm-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  disabled={saving}
                />
              </Field>
            </div>
            <Field orientation="horizontal">
              <Checkbox
                id="revoke-others"
                checked={revokeOthers}
                onCheckedChange={(v) => setRevokeOthers(!!v)}
                disabled={saving}
              />
              <FieldLabel htmlFor="revoke-others" className="font-normal">
                Sign out of all other devices
              </FieldLabel>
            </Field>
          </FieldGroup>
        </form>
      </CardContent>
      <CardFooter className="justify-end border-t border-border/80">
        <Button
          type="submit"
          form="change-password-form"
          size="sm"
          className="min-w-36 max-sm:h-10 max-sm:flex-1"
          disabled={saving || !current || !next || !confirm}
        >
          {saving ? <Loader2 className="size-4 animate-spin" /> : "Change password"}
        </Button>
      </CardFooter>
    </Card>
  );
}

// ─── Two-factor ──────────────────────────────────────────────────────────────

type TwoFactorStep = "password" | "scan" | "codes";

function TwoFactorCard({ enabled }: { enabled: boolean }) {
  const router = useRouter();
  const [dialog, setDialog] = useState<"enable" | "disable" | "regenerate" | null>(null);
  const [step, setStep] = useState<TwoFactorStep>("password");
  const [password, setPassword] = useState("");
  const [qr, setQr] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setStep("password");
    setPassword("");
    setQr(null);
    setSecret(null);
    setCode("");
    setBackupCodes([]);
  };

  const close = () => {
    setDialog(null);
    reset();
    router.refresh();
  };

  const startEnable = async () => {
    setBusy(true);
    const { data, error } = await authClient.twoFactor.enable({ password });
    setBusy(false);
    if (error || !data) {
      toast.error(error?.message || "Could not start two-factor setup");
      return;
    }
    setBackupCodes(data.backupCodes);
    try {
      setSecret(new URL(data.totpURI).searchParams.get("secret"));
    } catch {
      setSecret(null);
    }
    setQr(await QRCode.toDataURL(data.totpURI, { margin: 1, width: 200 }));
    setStep("scan");
  };

  const confirmEnable = async () => {
    setBusy(true);
    const { error } = await authClient.twoFactor.verifyTotp({ code });
    setBusy(false);
    if (error) {
      toast.error("That code did not match. Check your app and try again.");
      return;
    }
    toast.success("Two-factor authentication is on");
    setStep("codes");
  };

  const disable = async () => {
    setBusy(true);
    const { error } = await authClient.twoFactor.disable({ password });
    setBusy(false);
    if (error) {
      toast.error(error.message || "Could not disable two-factor");
      return;
    }
    toast.success("Two-factor authentication is off");
    close();
  };

  const regenerate = async () => {
    setBusy(true);
    const { data, error } = await authClient.twoFactor.generateBackupCodes({ password });
    setBusy(false);
    if (error || !data) {
      toast.error(error?.message || "Could not generate backup codes");
      return;
    }
    setBackupCodes(data.backupCodes);
    setStep("codes");
  };

  const copyCodes = async () => {
    try {
      await navigator.clipboard.writeText(backupCodes.join("\n"));
      toast.success("Backup codes copied");
    } catch {
      toast.error("Could not copy to clipboard");
    }
  };

  const passwordStep = (action: () => void, label: string) => (
    <>
      <div className="space-y-1.5">
        <Label htmlFor="tf-password" className="text-xs">Confirm with your password</Label>
        <Input placeholder="Your current password"
          id="tf-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
        />
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={close} disabled={busy}>Cancel</Button>
        <Button onClick={action} disabled={busy || !password}>
          {busy ? <Loader2 className="size-4 animate-spin" /> : label}
        </Button>
      </DialogFooter>
    </>
  );

  const codesStep = (
    <>
      <p className="text-sm text-muted-foreground">
        Save these one-time backup codes somewhere safe. Each can be used once if you lose
        access to your authenticator app.
      </p>
      <div className="grid grid-cols-1 gap-2 rounded-lg border bg-muted/30 p-3 font-mono text-sm min-[360px]:grid-cols-2">
        {backupCodes.map((c) => (
          <span key={c}>{c}</span>
        ))}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={copyCodes}>
          <Copy className="size-4 mr-1.5" /> Copy
        </Button>
        <Button onClick={close}>Done</Button>
      </DialogFooter>
    </>
  );

  return (
    <Card size="sm" className={CARD_CLASS}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck aria-hidden className="size-4 text-primary" />
          <h3>Two-factor authentication</h3>
        </CardTitle>
        <CardDescription>
          Require a code from an authenticator app (Google Authenticator, Microsoft
          Authenticator, 1Password…) when you sign in.
        </CardDescription>
        <CardAction>
          <Badge variant={enabled ? "default" : "outline"} className="text-xs">
            {enabled ? "On" : "Off"}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardFooter className="flex-wrap justify-end gap-2 border-t border-border/80">
        {enabled ? (
          <>
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive hover:bg-destructive/10 hover:text-destructive max-sm:h-10"
              onClick={() => setDialog("disable")}
            >
              <ShieldOff className="size-4 mr-1.5" /> Turn off
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              onClick={() => setDialog("regenerate")}
            >
              New backup codes
            </Button>
          </>
        ) : (
          <Button size="sm" className="max-sm:h-10 max-sm:flex-1" onClick={() => setDialog("enable")}>
            <ShieldCheck className="size-4 mr-1.5" /> Turn on
          </Button>
        )}
      </CardFooter>

      <Dialog open={dialog !== null} onOpenChange={(open) => !open && close()}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {dialog === "enable"
                ? "Set up two-factor authentication"
                : dialog === "disable"
                  ? "Turn off two-factor authentication"
                  : "Generate new backup codes"}
            </DialogTitle>
            <DialogDescription>
              {dialog === "regenerate" && step === "password"
                ? "Your previous backup codes stop working."
                : dialog === "disable"
                  ? "Your account will be protected by your password only."
                  : " "}
            </DialogDescription>
          </DialogHeader>

          {dialog === "enable" && step === "password" && passwordStep(startEnable, "Continue")}
          {dialog === "enable" && step === "scan" && (
            <>
              <p className="text-sm text-muted-foreground">
                Scan this QR code with your authenticator app, then enter the 6-digit code it shows.
              </p>
              {qr && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={qr} alt="Two-factor QR code" className="mx-auto size-48 rounded-lg border bg-white p-2" />
              )}
              {secret && (
                <p className="text-center text-xs text-muted-foreground">
                  Can&apos;t scan? Enter this key: <span className="font-mono break-all">{secret}</span>
                </p>
              )}
              <div className="flex justify-center">
                <InputOTP maxLength={6} value={code} onChange={setCode} inputMode="numeric">
                  <InputOTPGroup>
                    {Array.from({ length: 6 }, (_, i) => (
                      <InputOTPSlot key={i} index={i} />
                    ))}
                  </InputOTPGroup>
                </InputOTP>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={close} disabled={busy}>Cancel</Button>
                <Button onClick={confirmEnable} disabled={busy || code.length !== 6}>
                  {busy ? <Loader2 className="size-4 animate-spin" /> : "Verify and turn on"}
                </Button>
              </DialogFooter>
            </>
          )}
          {dialog === "disable" && passwordStep(disable, "Turn off")}
          {dialog === "regenerate" && step === "password" && passwordStep(regenerate, "Generate")}
          {step === "codes" && codesStep}
        </DialogContent>
      </Dialog>
    </Card>
  );
}

// ─── Sessions ────────────────────────────────────────────────────────────────

function SessionsCard({ currentToken }: { currentToken: string | null }) {
  const router = useRouter();
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    () =>
      authClient.listSessions().then(({ data, error }) => {
        if (error) {
          toast.error(error.message || "Failed to load sessions");
          setSessions([]);
          return;
        }
        const rows = (data ?? []) as SessionRow[];
        rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        setSessions(rows);
      }),
    [],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (token: string) => {
    setBusy(token);
    const { error } = await authClient.revokeSession({ token });
    setBusy(null);
    if (error) {
      toast.error(error.message || "Failed to sign out that device");
      return;
    }
    toast.success("Device signed out");
    load();
  };

  const revokeOthers = async () => {
    setBusy("others");
    const { error } = await authClient.revokeOtherSessions();
    setBusy(null);
    if (error) {
      toast.error(error.message || "Failed to sign out other devices");
      return;
    }
    toast.success("Signed out of all other devices");
    load();
    router.refresh();
  };

  const others = sessions?.filter((s) => s.token !== currentToken) ?? [];

  return (
    <Card size="sm" className={CARD_CLASS}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Laptop aria-hidden className="size-4 text-primary" />
          <h3>Active sessions</h3>
        </CardTitle>
        <CardDescription>Devices currently signed in to your account.</CardDescription>
        {others.length > 0 && (
          <CardAction>
            <Button
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              onClick={revokeOthers}
              disabled={busy !== null}
            >
              {busy === "others" ? <Loader2 className="size-4 animate-spin" /> : "Sign out others"}
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        {sessions === null ? (
          <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Loading sessions…
          </div>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No active sessions found.</p>
        ) : (
          <ScrollArea className="max-h-96 rounded-lg border border-border/80">
          <ItemGroup className="gap-0">
            {sessions.map((s) => {
              const current = s.token === currentToken;
              const Icon = isMobile(s.userAgent) ? Smartphone : Laptop;
              return (
                <Item key={s.id} role="listitem" size="sm" className="flex-nowrap rounded-none border-0 border-b border-border/80 last:border-b-0">
                  <ItemMedia className="size-9 rounded-lg bg-muted text-muted-foreground">
                    <Icon className="size-4" />
                  </ItemMedia>
                  <ItemContent className="min-w-0">
                    <ItemTitle className="w-full min-w-0">
                      <span className="truncate">{describeAgent(s.userAgent)}</span>
                      {current && (
                        <Badge variant="secondary" className="shrink-0 text-xs">
                          This device
                        </Badge>
                      )}
                    </ItemTitle>
                    <ItemDescription className="truncate text-xs">
                      {s.ipAddress || "Unknown IP"} · signed in{" "}
                      {formatRelativeDate(new Date(s.createdAt).toISOString())}
                    </ItemDescription>
                  </ItemContent>
                  {!current && (
                    <ItemActions>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-10 text-muted-foreground hover:bg-destructive/10 hover:text-destructive md:size-8"
                        title="Sign out this device"
                        aria-label={`Sign out ${describeAgent(s.userAgent)}`}
                        onClick={() => revoke(s.token)}
                        disabled={busy !== null}
                      >
                        {busy === s.token ? (
                          <Loader2 className="size-4 animate-spin" />
                        ) : (
                          <LogOut className="size-4" />
                        )}
                      </Button>
                    </ItemActions>
                  )}
                </Item>
              );
            })}
          </ItemGroup>
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}

interface AccountSecurityProps {
  twoFactorEnabled: boolean;
  currentSessionToken: string | null;
}

/** Password, two-factor and session management for the signed-in user. */
export function AccountSecurity({ twoFactorEnabled, currentSessionToken }: AccountSecurityProps) {
  return (
    <>
      <PasswordCard />
      <TwoFactorCard enabled={twoFactorEnabled} />
      <SessionsCard currentToken={currentSessionToken} />
    </>
  );
}
