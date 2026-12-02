"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Lock, LogIn } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { openShareLink } from "@/actions/share-links";

interface ShareGateProps {
  token: string;
  needsPassword: boolean;
  /** Opens left before the link stops working; null = unlimited. */
  opensLeft: number | null;
}

/**
 * Opens a gated share link in this browser: password check and/or one use of
 * a capped link. Opening is a deliberate POST so link previewers and mail
 * scanners cannot use up single-use links.
 */
export function ShareGate({ token, needsPassword, opensLeft }: ShareGateProps) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      try {
        const res = await openShareLink({ token, password: needsPassword ? password : undefined });
        if (res.ok) router.refresh();
        else setError(res.message ?? "Unable to open this link.");
      } catch {
        setError("Unable to open this link.");
      }
    });
  };

  return (
    <form onSubmit={submit} className="space-y-3">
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
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button
        type="submit"
        className="w-full"
        disabled={isPending || (needsPassword && password.length === 0)}
      >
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
