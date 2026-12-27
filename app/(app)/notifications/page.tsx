"use client";

import { useState, useEffect, useRef, useTransition, useCallback } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  AlertCircle,
  Bell,
  CheckCheck,
  FileIcon,
  Inbox,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/page-header";
import { formatRelativeDate } from "@/lib/format";
import {
  getNotifications,
  markAsRead,
  markAllRead,
  getUnreadCount,
} from "@/actions/notifications";
import { errorMessage, unwrap } from "@/lib/result";
import { NEW_NOTIFICATION_EVENT } from "@/lib/ui-events";
import { useChanged } from "@/hooks/use-changed";
import { uniqueById, type LoadStatus } from "@/hooks/use-infinite-list";
import { LoadMore } from "@/components/load-more";

interface NotificationItem {
  id: string;
  type: string;
  message: string;
  readAt: Date | string | null;
  createdAt: Date | string;
  file: {
    id: string;
    displayName: string;
  } | null;
}

export default function NotificationsPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<"all" | "unread">("all");
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [moreStatus, setMoreStatus] = useState<LoadStatus>("idle");
  const [moreError, setMoreError] = useState<string | null>(null);
  /** Bumped by every first-page load, so replies for an earlier tab are dropped. */
  const loadRun = useRef(0);
  const [loadError, setLoadError] = useState(false);
  const [isPending, startTransition] = useTransition();

  const loadUnreadCount = useCallback(
    () =>
      getUnreadCount()
        .then((result) => setUnreadCount(unwrap(result)))
        .catch((err: unknown) => console.error("Failed to load unread count", err)),
    [],
  );

  // Fetch the first page of a tab; the caller shows the loading state
  const fetchNotifications = useCallback(
    async (tab: "all" | "unread") => {
      const run = ++loadRun.current;
      try {
        const data = unwrap(await getNotifications({ unreadOnly: tab === "unread", limit: 20 }));
        if (run !== loadRun.current) return;
        setNotifications(data.notifications);
        setNextCursor(data.nextCursor);
      } catch {
        if (run !== loadRun.current) return;
        setLoadError(true);
      }
      setLoading(false);
    },
    [],
  );

  const showLoading = () => {
    setLoading(true);
    setLoadError(false);
    setMoreStatus("idle");
  };

  // Fetch the next page as the list is scrolled
  const fetchMoreNotifications = async () => {
    if (!nextCursor || moreStatus === "loading") return;
    const run = loadRun.current;
    setMoreStatus("loading");
    setMoreError(null);
    try {
      const data = unwrap(await getNotifications({
        unreadOnly: activeTab === "unread",
        limit: 20,
        cursor: nextCursor,
      }));
      if (run !== loadRun.current) return;
      setNotifications((prev) => uniqueById([...prev, ...data.notifications]));
      setNextCursor(data.nextCursor);
      setMoreStatus("idle");
    } catch (err) {
      if (run !== loadRun.current) return;
      setMoreError(errorMessage(err, "Failed to load more notifications"));
      setMoreStatus("error");
    }
  };

  // Sync unread count and fetch notifications when tab changes or on mount
  if (useChanged(activeTab)) showLoading();
  useEffect(() => {
    void loadUnreadCount();
    void fetchNotifications(activeTab);
  }, [activeTab, loadUnreadCount, fetchNotifications]);

  /** New ones go on top; the pages already loaded stay. */
  useEffect(() => {
    const onNew = async () => {
      const run = loadRun.current;
      void loadUnreadCount();
      try {
        const data = unwrap(await getNotifications({ unreadOnly: activeTab === "unread", limit: 20 }));
        if (run !== loadRun.current) return;
        setNotifications((prev) => uniqueById([...data.notifications, ...prev]));
      } catch (err) {
        console.error("Failed to load new notifications", err);
      }
    };
    window.addEventListener(NEW_NOTIFICATION_EVENT, onNew);
    return () => window.removeEventListener(NEW_NOTIFICATION_EVENT, onNew);
  }, [activeTab, loadUnreadCount]);

  const openNotification = async ({ id, readAt, file }: NotificationItem) => {
    const fileId = file?.id;
    try {
      if (!readAt) {
        unwrap(await markAsRead({ notificationId: id }));
        setNotifications((prev) =>
          activeTab === "unread"
            ? prev.filter((n) => n.id !== id)
            : prev.map((n) => (n.id === id ? { ...n, readAt: new Date() } : n)),
        );
        setUnreadCount((prev) => Math.max(0, prev - 1));
        router.refresh();
      }
      if (fileId) {
        router.push(`/files/${fileId}`);
      }
    } catch (err) {
      toast.error(errorMessage(err, "Failed to mark notification as read"));
    }
  };

  const handleMarkAllRead = () => {
    startTransition(async () => {
      try {
        unwrap(await markAllRead());
        setNotifications((prev) =>
          prev.map((n) => ({ ...n, readAt: new Date() })),
        );
        if (activeTab === "unread") {
          setNotifications([]);
          setNextCursor(undefined);
        }
        setUnreadCount(0);
        toast.success("All notifications marked as read");
        router.refresh();
      } catch (err) {
        toast.error(errorMessage(err, "Failed to mark all notifications as read"));
      }
    });
  };

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<Bell />}
        title="Notifications"
        description="File shares, mentions and collaborator activity."
        actions={
          unreadCount > 0 && (
            <Button
              onClick={handleMarkAllRead}
              disabled={isPending}
              variant="outline"
              size="sm"
              className="w-full cursor-pointer gap-2 border-border text-xs font-semibold hover:bg-muted max-sm:h-10 sm:w-auto"
            >
              {isPending ? (
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              ) : (
                <CheckCheck className="size-4 text-primary" />
              )}
              Mark all read
            </Button>
          )
        }
      />

      <Card className="overflow-hidden border border-border/80 py-0 shadow-xs">
        <Tabs
          defaultValue="all"
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as "all" | "unread")}
          className="w-full gap-0"
        >
          <CardHeader className="border-b border-border/50 px-3 py-3 sm:px-6">
            <div className="flex items-center justify-between gap-4">
              <TabsList className="grid h-10 w-full grid-cols-2 sm:w-60">
                <TabsTrigger value="all" className="text-xs">
                  All
                </TabsTrigger>
                <TabsTrigger
                  value="unread"
                  className="flex items-center gap-1.5 text-xs"
                >
                  Unread
                  {unreadCount > 0 && (
                    <Badge
                      variant="destructive"
                      className="flex h-4 min-w-4 items-center justify-center px-1 text-[11px]"
                    >
                      {unreadCount > 99 ? "99+" : unreadCount}
                    </Badge>
                  )}
                </TabsTrigger>
              </TabsList>
              <span className="hidden text-xs text-muted-foreground sm:inline">
                Newest first
              </span>
            </div>
          </CardHeader>

          <CardContent className="p-0">
            {loading ? (
              <div className="space-y-4 p-4 sm:p-6" role="status" aria-busy="true">
                <span className="sr-only">Loading notifications…</span>
                {[...Array(4)].map((_, i) => (
                  <div
                    key={i}
                    className="flex items-start gap-4 border-b border-border/30 pb-4 last:border-0"
                  >
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-4 w-3/5" />
                      <Skeleton className="h-3 w-1/5" />
                    </div>
                  </div>
                ))}
              </div>
            ) : loadError ? (
              <div className="flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
                <AlertCircle className="size-10 stroke-[1.5] text-destructive/70" />
                <div className="space-y-1">
                  <h2 className="text-base font-semibold">
                    Couldn&apos;t load notifications
                  </h2>
                  <p className="max-w-sm text-sm text-muted-foreground">
                    Check your connection and try again.
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="max-sm:h-10"
                  onClick={() => {
                    showLoading();
                    void fetchNotifications(activeTab);
                  }}
                >
                  <RefreshCw className="mr-2 size-3.5" /> Try again
                </Button>
              </div>
            ) : notifications.length === 0 && !nextCursor ? (
              <div className="flex flex-col items-center justify-center px-4 py-16 text-center sm:py-20">
                <Inbox className="mb-4 size-12 stroke-[1.2] text-muted-foreground/30" />
                <h2 className="text-base font-semibold text-foreground">
                  {activeTab === "unread" ? "All caught up" : "No notifications yet"}
                </h2>
                <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                  {activeTab === "unread"
                    ? "You have no unread notifications right now."
                    : "Shares, mentions, new versions and finished jobs will appear here."}
                </p>
              </div>
            ) : (
              <ScrollArea className="max-h-[min(40rem,70dvh)]">
              <ul className="divide-y divide-border/40">
                {notifications.map((item) => {
                  const isUnread = !item.readAt;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => openNotification(item)}
                        className={cn(
                          "group relative flex w-full cursor-pointer items-start gap-4 py-4 pr-4 pl-6 text-left transition-colors outline-none hover:bg-muted/40 focus-visible:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset sm:py-5 sm:pr-5 sm:pl-7",
                          isUnread && "bg-primary/5 hover:bg-primary/10",
                        )}
                      >
                        {isUnread && (
                          <span className="absolute top-6 left-2.5 size-2 rounded-full bg-primary sm:top-7">
                            <span className="sr-only">Unread</span>
                          </span>
                        )}

                        <div className="min-w-0 flex-1 space-y-1">
                          <p
                            className={cn(
                              "text-sm leading-relaxed break-words text-foreground",
                              isUnread && "font-medium",
                            )}
                          >
                            {item.message}
                          </p>

                          {item.file && (
                            <div className="mt-1 inline-flex max-w-full items-center gap-1 rounded bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary group-hover:underline">
                              <FileIcon className="size-3 shrink-0" />
                              <span className="truncate">{item.file.displayName}</span>
                            </div>
                          )}

                          <p className="text-xs text-muted-foreground">
                            {formatRelativeDate(item.createdAt.toString())}
                          </p>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {nextCursor && (
                <LoadMore
                  hasMore
                  status={moreStatus}
                  error={moreError}
                  onLoadMore={fetchMoreNotifications}
                  loadedCount={notifications.length}
                  noun="notifications"
                />
              )}
              </ScrollArea>
            )}
          </CardContent>
        </Tabs>
      </Card>
    </div>
  );
}
