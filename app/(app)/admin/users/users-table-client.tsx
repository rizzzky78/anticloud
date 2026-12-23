"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Search,
  Shield,
  ShieldAlert,
  User,
  ShieldCheck,
  Loader2,
  HardDrive,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/responsive-dialog";
import { setUserQuota } from "@/actions/users";
import { AdminUserActions } from "@/components/admin-user-actions";
import { AdminCreateUserDialog } from "@/components/admin-create-user-dialog";
import { formatBytes } from "@/lib/format";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { toast } from "sonner";
import { setSystemRole } from "@/actions/roles";
import { errorMessage, unwrap } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { pageOf, uniqueById, useInfiniteList } from "@/hooks/use-infinite-list";
import { useSearchQuery } from "@/hooks/use-search-query";
import { listUrl, SEARCH_MAX_LENGTH } from "@/lib/list-query";
import { LoadMore } from "@/components/load-more";
import { formatDate } from "@/lib/format";
import { Role } from "@prisma/client";

interface UserItem {
  id: string;
  name: string;
  email: string;
  image: string | null;
  username: string | null;
  role: Role;
  createdAt: Date | string;
  storageUsed: string;
  storageQuotaSetting: string | null;
  storageQuotaEffective: string | null;
  disabledAt: string | null;
  disabledReason: string | null;
  twoFactorEnabled: boolean;
}

const parsePage = pageOf<UserItem>("users");

type QuotaMode = "default" | "unlimited" | "custom";

const MIB = 1024 * 1024;

interface UsersTableClientProps {
  /** Server-rendered first page of `query`, newest first. */
  initialUsers: UserItem[];
  initialCursor?: string | null;
  /** Search the first page was rendered with. */
  query?: string;
  currentUserRole: string;
  currentUserId: string;
}

export function UsersTableClient({
  initialUsers,
  initialCursor = null,
  query = "",
  currentUserRole,
  currentUserId,
}: UsersTableClientProps) {
  const router = useRouter();
  const { term, setTerm, isPending: isSearching } = useSearchQuery(query);
  const more = useInfiniteList<UserItem>({
    url: listUrl("/api/v1/admin/users", query),
    initialCursor,
    resetToken: initialUsers,
    parse: parsePage,
  });
  /** Roles changed here show at once; the rows re-fetched by the refresh replace them. */
  const [newRoles, setNewRoles] = useState<Record<string, Role>>({});
  if (useChanged(more.items)) setNewRoles({});
  const users = useMemo(
    () =>
      uniqueById([...initialUsers, ...more.items]).map((u) =>
        newRoles[u.id] ? { ...u, role: newRoles[u.id] } : u,
      ),
    [initialUsers, more.items, newRoles],
  );
  const [quotaUser, setQuotaUser] = useState<UserItem | null>(null);
  const [quotaMode, setQuotaMode] = useState<QuotaMode>("default");
  const [quotaMb, setQuotaMb] = useState("");
  const [savingQuota, setSavingQuota] = useState(false);

  const openQuota = (user: UserItem) => {
    setQuotaUser(user);
    if (user.storageQuotaSetting === null) {
      setQuotaMode("default");
      setQuotaMb("");
    } else if (user.storageQuotaSetting === "0") {
      setQuotaMode("unlimited");
      setQuotaMb("");
    } else {
      setQuotaMode("custom");
      setQuotaMb(String(Math.round(Number(user.storageQuotaSetting) / MIB)));
    }
  };

  const saveQuota = async () => {
    if (!quotaUser) return;
    const mb = quotaMode === "custom" ? Number(quotaMb) : null;
    if (quotaMode === "custom" && (!Number.isInteger(mb) || (mb as number) < 1)) {
      toast.error("Enter a quota of at least 1 MB");
      return;
    }
    setSavingQuota(true);
    try {
      unwrap(await setUserQuota({
        userId: quotaUser.id,
        quotaMb: quotaMode === "default" ? null : quotaMode === "unlimited" ? 0 : mb,
      }));
      toast.success(`Quota updated for ${quotaUser.name}`);
      setQuotaUser(null);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update quota");
    } finally {
      setSavingQuota(false);
    }
  };
  const [isPending, startTransition] = useTransition();

  // Dialog State
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingChange, setPendingChange] = useState<{
    userId: string;
    userName: string;
    oldRole: Role;
    newRole: Role;
  } | null>(null);

  const getRoleBadge = (role: Role) => {
    switch (role) {
      case "SUPERADMIN":
        return (
          <Badge
            variant="outline"
            className="gap-1 flex items-center w-fit text-[10px] uppercase font-bold tracking-wider border-foreground/30 text-foreground bg-muted"
          >
            <ShieldAlert className="size-3 text-muted-foreground" /> Superadmin
          </Badge>
        );
      case "ADMIN":
        return (
          <Badge
            variant="outline"
            className="gap-1 flex items-center w-fit text-[10px] uppercase font-bold tracking-wider border-border text-foreground bg-muted/50"
          >
            <ShieldCheck className="size-3 text-muted-foreground" /> Admin
          </Badge>
        );
      case "VIEWER":
        return (
          <Badge
            variant="secondary"
            className="gap-1 flex items-center w-fit text-[10px] uppercase font-bold tracking-wider"
          >
            <User className="size-3" /> Viewer
          </Badge>
        );
      case "GUEST":
        return (
          <Badge
            variant="outline"
            className="gap-1 flex items-center w-fit text-[10px] uppercase font-bold tracking-wider"
          >
            <User className="size-3 text-muted-foreground" /> Guest
          </Badge>
        );
      default:
        return null;
    }
  };

  const handleRoleSelect = (userId: string, newRole: Role) => {
    const user = users.find((u) => u.id === userId);
    if (!user) return;
    if (user.role === newRole) return;

    // Set dialog target and open alert dialog
    setPendingChange({
      userId,
      userName: user.name,
      oldRole: user.role,
      newRole,
    });
    setConfirmOpen(true);
  };

  const confirmRoleChange = () => {
    if (!pendingChange) return;
    const { userId, newRole, userName } = pendingChange;

    startTransition(async () => {
      try {
        unwrap(await setSystemRole({ userId, newRole }));

        // Update local state
        setNewRoles((prev) => ({ ...prev, [userId]: newRole }));

        toast.success(`Successfully updated ${userName}'s role to ${newRole}`);
        router.refresh();
      } catch (err) {
        toast.error(errorMessage(err, "Failed to update role"));
      } finally {
        setPendingChange(null);
        setConfirmOpen(false);
      }
    });
  };

  // Check if current user is allowed to modify role of target user
  const canModifyRole = (targetUser: UserItem) => {
    // Cannot modify oneself
    if (targetUser.id === currentUserId) return false;

    // Only SUPERADMIN can modify a SUPERADMIN
    if (targetUser.role === "SUPERADMIN" && currentUserRole !== "SUPERADMIN")
      return false;

    // Only SUPERADMIN/ADMIN can modify system roles
    return currentUserRole === "SUPERADMIN" || currentUserRole === "ADMIN";
  };

  // Check if option is selectable
  const isOptionDisabled = (roleOption: Role) => {
    // Only SUPERADMIN can grant SUPERADMIN role
    if (roleOption === "SUPERADMIN" && currentUserRole !== "SUPERADMIN")
      return true;
    return false;
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex w-full items-center sm:max-w-sm">
          {isSearching ? (
            <Loader2 className="absolute left-3 size-4 animate-spin text-muted-foreground" />
          ) : (
            <Search className="absolute left-3 size-4 text-muted-foreground" />
          )}
          <Input
            placeholder="Search name, email or username…"
            aria-label="Search users"
            value={term}
            maxLength={SEARCH_MAX_LENGTH}
            onChange={(e) => setTerm(e.target.value)}
            className="pl-9 border-0"
          />
        </div>
        <AdminCreateUserDialog canCreateSuperadmin={currentUserRole === "SUPERADMIN"} />
      </div>

      <Card className="overflow-hidden border border-border/80 py-0 shadow-xs">
        <CardContent className="p-0">
          <ScrollArea className="max-h-[min(36rem,65dvh)]">
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead className="hidden w-36 @5xl/main:table-cell">Username</TableHead>
                <TableHead className="hidden w-32 md:table-cell">Role</TableHead>
                <TableHead className="hidden w-48 sm:table-cell">Storage</TableHead>
                <TableHead className="hidden w-32 @5xl/main:table-cell">Registered</TableHead>
                <TableHead className="w-40 text-right sm:w-60">
                  <span className="sr-only sm:not-sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {users.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="h-32 text-center text-muted-foreground"
                  >
                    No users found matching your search.
                  </TableCell>
                </TableRow>
              ) : (
                users.map((user) => {
                  const isCurrent = user.id === currentUserId;
                  const editable = canModifyRole(user);

                  return (
                    <TableRow
                      key={user.id}
                      className={isCurrent ? "bg-muted/10" : ""}
                    >
                      <TableCell className="font-medium">
                        <div className="flex min-w-0 items-center gap-3">
                          <Avatar className="hidden size-9 shrink-0 border border-border sm:flex">
                            <AvatarImage
                              src={user.image ?? undefined}
                              alt={user.name}
                            />
                            <AvatarFallback className="font-semibold text-xs">
                              {user.name.slice(0, 2).toUpperCase()}
                            </AvatarFallback>
                          </Avatar>
                          <div className="flex flex-col min-w-0">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate">{user.name}</span>
                              {isCurrent && (
                                <Badge
                                  variant="secondary"
                                  className="shrink-0 px-1 py-0 text-[11px] leading-none font-medium"
                                >
                                  You
                                </Badge>
                              )}
                            </span>
                            <span className="truncate text-xs font-normal text-muted-foreground">
                              {user.email}
                            </span>
                            <span className="flex items-center gap-1 text-xs font-normal text-muted-foreground md:hidden">
                              <span className="truncate">
                                {user.role.charAt(0) + user.role.slice(1).toLowerCase()}
                                <span className="sm:hidden">
                                  {" · "}
                                  {formatBytes(user.storageUsed)}
                                </span>
                              </span>
                              {(currentUserRole === "SUPERADMIN" || user.role !== "SUPERADMIN") && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="-my-2 size-9 shrink-0 sm:hidden"
                                  title="Set storage quota"
                                  aria-label={`Set storage quota for ${user.name}`}
                                  onClick={() => openQuota(user)}
                                >
                                  <HardDrive className="size-3.5" />
                                </Button>
                              )}
                            </span>
                            {(user.disabledAt || user.twoFactorEnabled) && (
                              <span className="flex flex-wrap gap-1 pt-0.5">
                                {user.disabledAt && (
                                  <Badge
                                    variant="destructive"
                                    className="px-1 py-0 text-[11px]"
                                    title={user.disabledReason ?? undefined}
                                  >
                                    Disabled
                                  </Badge>
                                )}
                                {user.twoFactorEnabled && (
                                  <Badge variant="outline" className="px-1 py-0 text-[11px]">
                                    2FA
                                  </Badge>
                                )}
                              </span>
                            )}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="hidden truncate font-mono text-sm text-muted-foreground @5xl/main:table-cell">
                        {user.username ? `@${user.username}` : "—"}
                      </TableCell>
                      <TableCell className="hidden md:table-cell">{getRoleBadge(user.role)}</TableCell>
                      <TableCell className="hidden text-sm sm:table-cell">
                        <div className="flex items-center gap-1.5">
                          <span className="whitespace-nowrap">
                            {formatBytes(user.storageUsed)}
                            <span className="text-muted-foreground">
                              {" / "}
                              {user.storageQuotaEffective === null
                                ? "∞"
                                : formatBytes(user.storageQuotaEffective)}
                            </span>
                          </span>
                          {(currentUserRole === "SUPERADMIN" || user.role !== "SUPERADMIN") && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-9 md:size-7"
                              title="Set storage quota"
                              aria-label={`Set storage quota for ${user.name}`}
                              onClick={() => openQuota(user)}
                            >
                              <HardDrive className="size-3.5" />
                            </Button>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="hidden text-sm text-muted-foreground @5xl/main:table-cell">
                        {formatDate(user.createdAt.toString())}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                        {editable ? (
                          <Select
                            value={user.role}
                            onValueChange={(val) =>
                              handleRoleSelect(user.id, val as Role)
                            }
                            disabled={isPending}
                          >
                            <SelectTrigger
                              className="w-24 cursor-pointer text-xs sm:w-36"
                              aria-label={`Role for ${user.name}`}
                            >
                              <SelectValue placeholder="Select role" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem
                                value="SUPERADMIN"
                                disabled={isOptionDisabled("SUPERADMIN")}
                              >
                                Superadmin
                              </SelectItem>
                              <SelectItem
                                value="ADMIN"
                                disabled={isOptionDisabled("ADMIN")}
                              >
                                Admin
                              </SelectItem>
                              <SelectItem
                                value="VIEWER"
                                disabled={isOptionDisabled("VIEWER")}
                              >
                                Viewer
                              </SelectItem>
                              <SelectItem
                                value="GUEST"
                                disabled={isOptionDisabled("GUEST")}
                              >
                                Guest
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        ) : (
                          <span className="pr-2 text-xs text-muted-foreground">
                            {isCurrent ? "You" : "Locked"}
                          </span>
                        )}
                        {editable && (
                          <span className="inline-flex shrink-0">
                            <AdminUserActions user={user} />
                          </span>
                        )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
          {(more.hasMore || more.items.length > 0) && (
            <LoadMore
              hasMore={more.hasMore}
              status={more.status}
              error={more.error}
              onLoadMore={more.loadMore}
              loadedCount={users.length}
              noun="users"
            />
          )}
          </ScrollArea>
        </CardContent>
      </Card>

      {/* Confirmation Dialog */}
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <Shield className="size-5 text-muted-foreground" />
              Confirm Role Change
            </AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to change{" "}
              <strong>{pendingChange?.userName}</strong>&apos;s role from{" "}
              <strong className="uppercase">{pendingChange?.oldRole}</strong> to{" "}
              <strong className="uppercase text-foreground font-bold">
                {pendingChange?.newRole}
              </strong>
              ?
              <br />
              This will update their system-wide access permissions immediately.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmRoleChange}
              disabled={isPending}
              className="bg-primary text-primary-foreground hover:bg-primary/90 flex items-center gap-1.5 cursor-pointer"
            >
              {isPending && <Loader2 className="size-4 animate-spin" />}
              Confirm Change
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={!!quotaUser} onOpenChange={(open) => !open && setQuotaUser(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Storage quota</DialogTitle>
            <DialogDescription>
              {quotaUser?.name} uses {quotaUser ? formatBytes(quotaUser.storageUsed) : ""} (files,
              recycle bin and version history).
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Select value={quotaMode} onValueChange={(v) => setQuotaMode(v as QuotaMode)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="default">Deployment default</SelectItem>
                <SelectItem value="unlimited">Unlimited</SelectItem>
                <SelectItem value="custom">Custom limit</SelectItem>
              </SelectContent>
            </Select>
            {quotaMode === "custom" && (
              <div className="space-y-1.5">
                <Label htmlFor="quota-mb" className="text-xs">Limit (MB)</Label>
                <Input placeholder="e.g. 10240"
                  id="quota-mb"
                  type="number"
                  min={1}
                  value={quotaMb}
                  onChange={(e) => setQuotaMb(e.target.value)}
                />
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setQuotaUser(null)} disabled={savingQuota}>
              Cancel
            </Button>
            <Button onClick={saveQuota} disabled={savingQuota}>
              {savingQuota ? <Loader2 className="size-4 animate-spin" /> : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
