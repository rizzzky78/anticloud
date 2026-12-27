"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Ban, CheckCircle2, KeyRound, Loader2, LogOut, MoreHorizontal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/responsive-dialog";
import { Command, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import {
  deleteUserAccount,
  resetUserPassword,
  setUserDisabled,
  signOutUserEverywhere,
} from "@/actions/admin-users";
import { getUsers } from "@/actions/users";
import { SEARCH_MAX_LENGTH } from "@/lib/list-query";
import { unwrap } from "@/lib/result";
import { PASSWORD_MIN_LENGTH } from "@/lib/password-policy";

interface AdminUserActionsProps {
  user: { id: string; name: string; disabledAt: string | null };
}

interface TransferRecipient {
  id: string;
  name: string;
  email: string;
}

type DialogKind = "password" | "disable" | "delete" | null;

/** Searchable choice of who receives a deleted user's files: any other active account, or nobody. */
function TransferPicker({
  excludeId,
  value,
  onChange,
}: {
  excludeId: string;
  value: TransferRecipient | null;
  onChange: (recipient: TransferRecipient | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<TransferRecipient[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    let cancelled = false;
    const t = setTimeout(
      () => {
        setStatus("loading");
        getUsers({ q: query.trim() })
          .then(unwrap)
          .then(({ users }) => {
            if (cancelled) return;
            setPeople(users.filter((u) => u.id !== excludeId && !u.disabledAt));
            setStatus("ready");
          })
          .catch(() => {
            if (cancelled) return;
            setPeople([]);
            setStatus("error");
          });
      },
      query ? 250 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [query, excludeId]);

  return (
    <div className="space-y-1.5">
      <Label className="text-xs">Transfer files and folders to</Label>
      <Command shouldFilter={false} label="Transfer files and folders to" className="h-auto rounded-lg border">
        <CommandInput
          placeholder="Search name, email or username…"
          value={query}
          maxLength={SEARCH_MAX_LENGTH}
          onValueChange={setQuery}
        />
        <CommandList className="max-h-48 p-1">
          <CommandItem value="none" data-checked={value === null} onSelect={() => onChange(null)}>
            Nobody (keep as unowned)
          </CommandItem>
          {people.map((p) => (
            <CommandItem
              key={p.id}
              value={p.id}
              data-checked={value?.id === p.id}
              onSelect={() => onChange({ id: p.id, name: p.name, email: p.email })}
            >
              <span className="truncate">
                {p.name} ({p.email})
              </span>
            </CommandItem>
          ))}
        </CommandList>
      </Command>
      <p className="text-xs text-muted-foreground" aria-live="polite">
        {status === "error"
          ? "Could not load people. Change the search to try again."
          : status === "ready" && people.length === 0
            ? "No other active account matches."
            : value
              ? `Everything goes to ${value.name} (${value.email}).`
              : "Files and folders stay unowned."}
      </p>
    </div>
  );
}

/** Per-user lifecycle actions in the admin users table. */
export function AdminUserActions({ user }: AdminUserActionsProps) {
  const router = useRouter();
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [password, setPassword] = useState("");
  const [reason, setReason] = useState("");
  const [transferTo, setTransferTo] = useState<TransferRecipient | null>(null);
  const [isPending, startTransition] = useTransition();

  const run = (fn: () => Promise<unknown>, success: string) =>
    startTransition(async () => {
      try {
        await fn();
        toast.success(success);
        setDialog(null);
        setPassword("");
        setReason("");
        router.refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Action failed");
      }
    });

  const disabled = !!user.disabledAt;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-10 md:size-8"
            title="Account actions"
            aria-label={`Account actions for ${user.name}`}
            disabled={isPending}
          >
            {isPending ? <Loader2 className="size-4 animate-spin" /> : <MoreHorizontal className="size-4" />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem onClick={() => setDialog("password")}>
            <KeyRound className="size-4 mr-2" /> Reset password
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => run(() => signOutUserEverywhere({ userId: user.id }).then(unwrap), `${user.name} was signed out everywhere`)}
          >
            <LogOut className="size-4 mr-2" /> Sign out everywhere
          </DropdownMenuItem>
          {disabled ? (
            <DropdownMenuItem
              onClick={() => run(() => setUserDisabled({ userId: user.id, disabled: false }).then(unwrap), `${user.name} can sign in again`)}
            >
              <CheckCircle2 className="size-4 mr-2" /> Enable account
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onClick={() => setDialog("disable")}>
              <Ban className="size-4 mr-2" /> Disable account
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onClick={() => setDialog("delete")}
          >
            <Trash2 className="size-4 mr-2" /> Delete account
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent>
          {dialog === "password" && (
            <>
              <DialogHeader>
                <DialogTitle>Reset password</DialogTitle>
                <DialogDescription>
                  Set a new password for {user.name}. They are signed out everywhere and should
                  change it after signing in.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <Label htmlFor="reset-password" className="text-xs">New password</Label>
                <Input
                  id="reset-password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={`At least ${PASSWORD_MIN_LENGTH} characters`}
                />
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setDialog(null)} disabled={isPending}>Cancel</Button>
                <Button
                  onClick={() => run(() => resetUserPassword({ userId: user.id, password }).then(unwrap), "Password reset")}
                  disabled={isPending || password.length < PASSWORD_MIN_LENGTH}
                >
                  {isPending ? <Loader2 className="size-4 animate-spin" /> : "Reset password"}
                </Button>
              </DialogFooter>
            </>
          )}

          {dialog === "disable" && (
            <>
              <DialogHeader>
                <DialogTitle>Disable {user.name}?</DialogTitle>
                <DialogDescription>
                  They are signed out immediately and cannot sign in until re-enabled. Their files
                  stay where they are.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <Label htmlFor="disable-reason" className="text-xs">Reason (optional)</Label>
                <Input
                  id="disable-reason"
                  value={reason}
                  maxLength={280}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. Left the company"
                />
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setDialog(null)} disabled={isPending}>Cancel</Button>
                <Button
                  variant="destructive"
                  onClick={() =>
                    run(
                      () => setUserDisabled({ userId: user.id, disabled: true, reason: reason || undefined }).then(unwrap),
                      `${user.name} was disabled`,
                    )
                  }
                  disabled={isPending}
                >
                  {isPending ? <Loader2 className="size-4 animate-spin" /> : "Disable account"}
                </Button>
              </DialogFooter>
            </>
          )}

          {dialog === "delete" && (
            <>
              <DialogHeader>
                <DialogTitle>Delete {user.name}?</DialogTitle>
                <DialogDescription>
                  The account, its sessions, shares and memberships are removed permanently.
                  Choose who receives their files and folders, or leave them unowned. Public links
                  they created keep working until someone who manages the file or folder revokes them.
                  Copies of their files in their Google Drive are deleted.
                </DialogDescription>
              </DialogHeader>
              <TransferPicker excludeId={user.id} value={transferTo} onChange={setTransferTo} />
              <DialogFooter>
                <Button variant="outline" onClick={() => setDialog(null)} disabled={isPending}>Cancel</Button>
                <Button
                  variant="destructive"
                  onClick={() =>
                    run(
                      () =>
                        deleteUserAccount({
                          userId: user.id,
                          transferToUserId: transferTo?.id ?? null,
                        }).then(unwrap),
                      `${user.name} was deleted`,
                    )
                  }
                  disabled={isPending}
                >
                  {isPending ? <Loader2 className="size-4 animate-spin" /> : "Delete account"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
