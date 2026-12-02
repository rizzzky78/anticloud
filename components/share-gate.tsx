"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Lock, LogIn, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { openShareLink, sendShareOtp } from "@/actions/share-links";
import { unwrap } from "@/lib/result";

interface ShareGateProps {
  token: string;
  needsPassword: boolean;
  /** Masked recipient address when a one-time email code is required. */
  otpEmail: string | null;
  /** Opens left before the link stops working; null = unlimited. */
  opensLeft: number | null;
}

/**
 * Opens a gated share link in this browser: password, email code and/or one
 * use of a capped link. Opening is a deliberate POST so link previewers and
 * mail scanners cannot use up single-use links.
 */
export function ShareGate({ token, needsPassword, otpEmail, opensLeft }: ShareGateProps) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [codeNotice, setCodeNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [isSending, startSending] = useTransition();

  const requestCode = () => {
    setError(null);
    startSending(async () => {
      try {
        const res = unwrap(await sendShareOtp({ token }));
        if (res.ok) setCodeNotice(res.message);
        else setError(res.message);
      } catch {
        setError("The code could not be sent. Try again later.");
      }
    });
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      try {
        const res = unwrap(await openShareLink({
          token,
          password: needsPassword ? password : undefined,
          code: otpEmail ? code : undefined,
        }));
        if (res.ok) router.refresh();
        else setError(res.message ?? "Unable to open this link.");
      } catch {
        setError("Unable to open this link.");
      }
    });
  };

  const ready =
    (!needsPassword || password.length > 0) && (!otpEmail || /^\d{6}$/.test(code));

  return (
    <form onSubmit={submit} className="space-y-4">
      {otpEmail && (
        <div className="space-y-2">
          <Label className="flex items-center gap-1.5">
            <Mail className="size-3.5" /> Verify it is you
          </Label>
          <p className="text-xs text-muted-foreground">
            {codeNotice ?? `This link was sent to ${otpEmail}. We will email a one-time code there.`}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <InputOTP
              maxLength={6}
              value={code}
              onChange={(v) => setCode(v.replace(/\D/g, ""))}
              disabled={isPending}
              aria-label="One-time code"
            >
              <InputOTPGroup>
                {Array.from({ length: 6 }, (_, i) => (
                  <InputOTPSlot key={i} index={i} />
                ))}
              </InputOTPGroup>
            </InputOTP>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={requestCode}
              disabled={isSending || isPending}
            >
              {isSending ? <Loader2 className="size-4 animate-spin" /> : codeNotice ? "Resend code" : "Send code"}
            </Button>
          </div>
        </div>
      )}
      {needsPassword && (
        <div className="space-y-1.5">
          <Label htmlFor="share-password" className="flex items-center gap-1.5">
            <Lock className="size-3.5" /> This link is password protected
          </Label>
          <Input
            id="share-password"
            type="password"
            autoComplete="off"
            maxLength={128}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter password"
            disabled={isPending}
          />
        </div>
      )}
      {opensLeft !== null && (
        <p className="text-xs text-muted-foreground">
          This link can be opened {opensLeft} more time{opensLeft === 1 ? "" : "s"}. Opening it
          here keeps it available in this browser for 12 hours.
        </p>
      )}
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" className="w-full" disabled={isPending || !ready}>
        {isPending ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <>
            <LogIn className="mr-2 size-4" /> Open
          </>
        )}
      </Button>
    </form>
  );
}
