"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Crown,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  Search,
  Trash2,
  UserMinus,
  UserPlus,
  UsersRound,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/responsive-dialog";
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
import { cn } from "@/lib/utils";
import { searchUsers } from "@/actions/users";
import {
  addGroupMember,
  createGroup,
  deleteGroup,
  getGroup,
  removeGroupMember,
  setGroupManager,
  updateGroup,
  type GroupDetail,
  type GroupSummary,
} from "@/actions/groups";
import { errorMessage, unwrap } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { pageOf, uniqueById, useInfiniteList } from "@/hooks/use-infinite-list";
import { useSearchQuery } from "@/hooks/use-search-query";
import { listUrl, SEARCH_MAX_LENGTH } from "@/lib/list-query";
import { LoadMore } from "@/components/load-more";

const parsePage = pageOf<GroupSummary>("groups");

interface GroupsClientProps {
  /** Server-rendered first page of `query`, alphabetical. */
  initialGroups: GroupSummary[];
  initialCursor?: string | null;
  /** Name filter the first page was rendered with. */
  query?: string;
  currentUserId: string;
  isAdmin: boolean;
}

interface UserHit {
  id: string;
  name: string;
  username: string | null;
  email: string;
  image: string | null;
}

function initials(name: string) {
  return name
    .split(" ")
    .map((n) => n[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

export function GroupsClient({
  initialGroups,
  initialCursor = null,
  query = "",
  currentUserId,
  isAdmin,
}: GroupsClientProps) {
  const router = useRouter();
  const { term, setTerm, isPending: isSearching } = useSearchQuery(query);
  const more = useInfiniteList<GroupSummary>({
    url: listUrl("/api/v1/groups", query),
    initialCursor,
    resetToken: initialGroups,
    parse: parsePage,
  });
  const groups = useMemo(() => uniqueById([...initialGroups, ...more.items]), [initialGroups, more.items]);
  const [selectedId, setSelectedId] = useState<string | null>(initialGroups[0]?.id ?? null);
  const [detail, setDetail] = useState<GroupDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(initialGroups.length > 0);
  const [isPending, startTransition] = useTransition();

  // Create / edit dialog
  const [editOpen, setEditOpen] = useState(false);
  const [editMode, setEditMode] = useState<"create" | "edit">("create");
  const [formName, setFormName] = useState("");
  const [formDescription, setFormDescription] = useState("");

  const [deleteOpen, setDeleteOpen] = useState(false);

  // Member search
  const [memberQuery, setMemberQuery] = useState("");
  const [memberHits, setMemberHits] = useState<UserHit[]>([]);

  const loadDetail = useCallback(
    (groupId: string) =>
      getGroup({ groupId })
        .then((result) => setDetail(unwrap(result)))
        .catch((err: unknown) => {
          toast.error(errorMessage(err, "Failed to load group"));
          setDetail(null);
        })
        .finally(() => setLoadingDetail(false)),
    [],
  );

  if (useChanged(selectedId)) {
    setLoadingDetail(selectedId !== null);
    if (!selectedId) setDetail(null);
  }
  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const searchesMembers = memberQuery.trim().length >= 2;
  if (useChanged(searchesMembers) && !searchesMembers) setMemberHits([]);
  useEffect(() => {
    const q = memberQuery.trim();
    if (q.length < 2) return;
    const t = setTimeout(async () => {
      try {
        const users = unwrap(await searchUsers(q)) as UserHit[];
        const memberIds = new Set(detail?.members.map((m) => m.userId));
        setMemberHits(users.filter((u) => !memberIds.has(u.id)));
      } catch {
        setMemberHits([]);
      }
    }, 200);
    return () => clearTimeout(t);
  }, [memberQuery, detail]);

  const run = (fn: () => Promise<void>, fallback: string) => {
    startTransition(async () => {
      try {
        await fn();
      } catch (err) {
        toast.error(errorMessage(err, fallback));
      }
    });
  };

  const openCreate = () => {
    setEditMode("create");
    setFormName("");
    setFormDescription("");
    setEditOpen(true);
  };

  const openEdit = () => {
    if (!detail) return;
    setEditMode("edit");
    setFormName(detail.name);
    setFormDescription(detail.description ?? "");
    setEditOpen(true);
  };

  const submitForm = () =>
    run(async () => {
      if (editMode === "create") {
        const { groupId } = unwrap(await createGroup({ name: formName, description: formDescription }));
        toast.success(`Group "${formName.trim()}" created`);
        router.refresh();
        setSelectedId(groupId);
      } else if (detail) {
        unwrap(await updateGroup({ groupId: detail.id, name: formName, description: formDescription }));
        toast.success("Group updated");
        router.refresh();
        await loadDetail(detail.id);
      }
      setEditOpen(false);
    }, "Failed to save group");

  const confirmDelete = () =>
    run(async () => {
      if (!detail) return;
      unwrap(await deleteGroup({ groupId: detail.id }));
      toast.success(`Group "${detail.name}" deleted`);
      setDeleteOpen(false);
      setSelectedId(null);
      router.refresh();
    }, "Failed to delete group");

  const addMember = (user: UserHit) =>
    run(async () => {
      if (!detail) return;
      unwrap(await addGroupMember({ groupId: detail.id, userId: user.id }));
      toast.success(`${user.name} added`);
      setMemberQuery("");
      setMemberHits([]);
      router.refresh();
      await loadDetail(detail.id);
    }, "Failed to add member");

  const removeMember = (userId: string, name: string) =>
    run(async () => {
      if (!detail) return;
      unwrap(await removeGroupMember({ groupId: detail.id, userId }));
      const leaving = userId === currentUserId;
      toast.success(leaving ? `You left "${detail.name}"` : `${name} removed`);
      router.refresh();
      if (leaving && !detail.canManage) setSelectedId(null);
      else await loadDetail(detail.id);
    }, "Failed to remove member");

  const toggleManager = (userId: string, isManager: boolean) =>
    run(async () => {
      if (!detail) return;
      unwrap(await setGroupManager({ groupId: detail.id, userId, isManager }));
      await loadDetail(detail.id);
    }, "Failed to update member");

  // Below lg the detail card stacks under the list, so bring it into view.
  const detailRef = useRef<HTMLDivElement>(null);
  const selectGroup = (id: string) => {
    setSelectedId(id);
    if (window.matchMedia("(max-width: 1023px)").matches) {
      requestAnimationFrame(() =>
        detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
    }
  };

  return (
    <div className="grid items-start gap-4 sm:gap-6 @3xl/main:grid-cols-3">
      {/* Group list */}
      <Card className="min-w-0 overflow-hidden py-0 @3xl/main:col-span-1">
        <CardHeader className="border-b py-4 space-y-3">
          <div className="flex items-center justify-between">
            <CardTitle className="text-sm font-semibold">
              {query ? "Matching groups" : "All groups"} ({groups.length}
              {more.hasMore && "+"})
            </CardTitle>
            {isAdmin && (
              <Button size="sm" onClick={openCreate}>
                <Plus className="size-4 mr-1" /> New
              </Button>
            )}
          </div>
          <div className="relative">
            {isSearching ? (
              <Loader2 className="absolute left-3 top-[calc(50%-0.5rem)] size-4 animate-spin text-muted-foreground" />
            ) : (
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
            )}
            <Input
              value={term}
              maxLength={SEARCH_MAX_LENGTH}
              onChange={(e) => setTerm(e.target.value)}
              placeholder="Filter groups…"
              aria-label="Filter groups"
              className="pl-9"
            />
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {groups.length === 0 ? (
            <div className="flex flex-col items-center gap-1 p-8 text-center text-muted-foreground">
              <UsersRound className="size-8 text-muted-foreground/30" />
              <span className="text-sm">{query ? "No group matches the filter" : "No groups yet"}</span>
              {isAdmin && !query && <span className="text-xs">Create one to share files with a team.</span>}
            </div>
          ) : (
            <ScrollArea className="max-h-[40dvh] @3xl/main:max-h-[60dvh]">
            <ul className="divide-y">
              {groups.map((g) => (
                <li key={g.id}>
                  <button
                    type="button"
                    onClick={() => selectGroup(g.id)}
                    aria-current={selectedId === g.id ? "true" : undefined}
                    className={cn(
                      "flex min-h-14 w-full items-center justify-between gap-2 px-4 py-3 text-left outline-none hover:bg-muted/40 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
                      selectedId === g.id && "bg-muted/60",
                    )}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{g.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {g.memberCount} member{g.memberCount === 1 ? "" : "s"}
                      </p>
                    </div>
                    {g.isMember && (
                      <Badge variant={g.isManager ? "default" : "secondary"} className="shrink-0 text-xs">
                        {g.isManager ? "Manager" : "Member"}
                      </Badge>
                    )}
                  </button>
                </li>
              ))}
            </ul>
            {(more.hasMore || more.items.length > 0) && (
              <LoadMore
                hasMore={more.hasMore}
                status={more.status}
                error={more.error}
                onLoadMore={more.loadMore}
                loadedCount={groups.length}
                noun="groups"
              />
            )}
            </ScrollArea>
          )}
        </CardContent>
      </Card>

      {/* Group detail */}
      <Card ref={detailRef} className="min-w-0 scroll-mt-20 @3xl/main:col-span-2">
        {!selectedId ? (
          <CardContent className="flex flex-col items-center gap-2 py-16 text-center text-muted-foreground">
            <UsersRound className="size-10 text-muted-foreground/30" />
            <span className="text-sm">Select a group to see its members.</span>
          </CardContent>
        ) : loadingDetail && !detail ? (
          <CardContent className="flex items-center gap-2 py-16 justify-center text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Loading group…
          </CardContent>
        ) : detail ? (
          <>
            <CardHeader className="border-b">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="space-y-1 min-w-0">
                  <CardTitle className="text-lg break-words">{detail.name}</CardTitle>
                  {detail.description && (
                    <p className="text-sm text-muted-foreground">{detail.description}</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2 shrink-0">
                  {detail.canManage && (
                    <Button variant="outline" size="sm" onClick={openEdit} disabled={isPending}>
                      <Pencil className="size-3.5 mr-1" /> Edit
                    </Button>
                  )}
                  {detail.isMember && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => removeMember(currentUserId, "")}
                      disabled={isPending}
                    >
                      <LogOut className="size-3.5 mr-1" /> Leave
                    </Button>
                  )}
                  {isAdmin && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive hover:bg-destructive/10"
                      onClick={() => setDeleteOpen(true)}
                      disabled={isPending}
                    >
                      <Trash2 className="size-3.5 mr-1" /> Delete
                    </Button>
                  )}
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4 pt-4">
              {detail.canManage && (
                <div className="space-y-2">
                  <Label className="text-xs flex items-center gap-1.5">
                    <UserPlus className="size-3.5" /> Add member
                  </Label>
                  <Input
                    value={memberQuery}
                    onChange={(e) => setMemberQuery(e.target.value)}
                    placeholder="Search name, email or username…"
                    aria-label="Search people to add"
                    disabled={isPending}
                  />
                  {memberHits.length > 0 && (
                    <ScrollArea className="max-h-48 rounded-lg border">
                    <ul className="divide-y">
                      {memberHits.map((u) => (
                        <li key={u.id}>
                          <button
                            type="button"
                            onClick={() => addMember(u)}
                            disabled={isPending}
                            className="flex min-h-11 w-full min-w-0 items-center gap-2 px-3 py-2 text-left outline-none hover:bg-muted/40 focus-visible:bg-muted/60"
                          >
                            <Avatar className="size-6 shrink-0">
                              {u.image && <AvatarImage src={u.image} alt={u.name} />}
                              <AvatarFallback className="text-[0.6rem]">{initials(u.name)}</AvatarFallback>
                            </Avatar>
                            <span className="truncate text-sm font-medium">{u.name}</span>
                            <span className="min-w-0 truncate text-xs text-muted-foreground">
                              {u.username ? `@${u.username}` : u.email}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                    </ScrollArea>
                  )}
                </div>
              )}

              <div className="space-y-2">
                <h4 className="text-sm font-semibold">Members ({detail.members.length})</h4>
                {detail.members.length === 0 ? (
                  <p className="text-sm text-muted-foreground">This group has no members yet.</p>
                ) : (
                  <ScrollArea className="max-h-80 rounded-lg border">
                  <ul className="divide-y">
                    {detail.members.map((m) => (
                      <li key={m.userId} className="flex items-center justify-between gap-2 py-2 pr-1.5 pl-3 sm:gap-3 sm:py-2.5 sm:pr-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <Avatar className="size-8 shrink-0">
                            {m.image && <AvatarImage src={m.image} alt={m.name} />}
                            <AvatarFallback className="text-xs">{initials(m.name)}</AvatarFallback>
                          </Avatar>
                          <div className="min-w-0">
                            <p className="flex min-w-0 items-center gap-2 text-sm font-medium">
                              <span className="truncate">{m.name}</span>
                              {m.isManager && (
                                <Badge variant="secondary" className="shrink-0 gap-1 text-xs">
                                  <Crown className="size-3" /> Manager
                                </Badge>
                              )}
                            </p>
                            <p className="text-xs text-muted-foreground truncate">
                              {m.username ? `@${m.username}` : m.email}
                            </p>
                          </div>
                        </div>
                        {detail.canManage && m.userId !== currentUserId && (
                          <div className="flex items-center gap-1 shrink-0">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-10 md:size-8"
                              title={m.isManager ? "Remove manager rights" : "Make manager"}
                              aria-label={m.isManager ? `Remove manager rights from ${m.name}` : `Make ${m.name} a manager`}
                              aria-pressed={m.isManager}
                              onClick={() => toggleManager(m.userId, !m.isManager)}
                              disabled={isPending}
                            >
                              <Crown className={cn("size-4", m.isManager && "text-primary")} />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-10 text-muted-foreground hover:bg-destructive/10 hover:text-destructive md:size-8"
                              title="Remove from group"
                              aria-label={`Remove ${m.name} from group`}
                              onClick={() => removeMember(m.userId, m.name)}
                              disabled={isPending}
                            >
                              <UserMinus className="size-4" />
                            </Button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                  </ScrollArea>
                )}
              </div>
            </CardContent>
          </>
        ) : null}
      </Card>

      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editMode === "create" ? "New group" : "Edit group"}</DialogTitle>
            <DialogDescription>
              Groups let you share files with a whole team in one step.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="group-name">Name</Label>
              <Input
                id="group-name"
                value={formName}
                maxLength={64}
                onChange={(e) => setFormName(e.target.value)}
                placeholder="e.g. Finance"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="group-description">Description (optional)</Label>
              <Textarea placeholder="What is this group for? (optional)"
                id="group-description"
                value={formDescription}
                maxLength={280}
                onChange={(e) => setFormDescription(e.target.value)}
                rows={3}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditOpen(false)} disabled={isPending}>
              Cancel
            </Button>
            <Button onClick={submitForm} disabled={isPending || formName.trim().length < 2}>
              {isPending ? <Loader2 className="size-4 animate-spin" /> : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete group?</AlertDialogTitle>
            <AlertDialogDescription>
              &quot;{detail?.name}&quot; will be removed, and its members lose every file
              access that was shared through this group.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.preventDefault();
                confirmDelete();
              }}
              disabled={isPending}
            >
              {isPending ? "Deleting..." : "Delete group"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
