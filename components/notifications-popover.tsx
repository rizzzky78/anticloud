"use client";

import { useState, useEffect, useTransition, useCallback, useRef } from "react";
import Link from "next/link";
import { useRouter, usePathname } from "next/navigation";
import { BellIcon, CheckIcon, FileIcon, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { formatRelativeDate } from "@/lib/format";
import {
  getNotifications,
  markAsRead,
  markAllRead,
  getUnreadCount,
} from "@/actions/notifications";
import { errorMessage, unwrap } from "@/lib/result";
import { NEW_NOTIFICATION_EVENT } from "@/lib/ui-events";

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

/** Wait before opening the live stream again after the server refused it. */
const STREAM_RETRY_MS = 60_000;

export function NotificationsPopover() {
  const router = useRouter();
  const pathname = usePathname();
  const [isOpen, setIsOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [isPending, startTransition] = useTransition();

  // Load unread count
  const loadUnreadCount = useCallback(
    () =>
      getUnreadCount()
        .then((result) => setUnreadCount(unwrap(result)))
        .catch((err: unknown) => console.error("Failed to load unread count", err)),
    [],
  );

  // Load recent notifications
  const loadNotifications = useCallback(async () => {
    setLoading(true);
    try {
      const data = unwrap(await getNotifications({ limit: 10 }));
      setNotifications(data.notifications);
    } catch (err) {
      console.error("Failed to load notifications", err);
    } finally {
      setLoading(false);
    }
  }, []);

  // Keep the latest open state for the long-lived stream handlers.
  const isOpenRef = useRef(isOpen);
  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  // Live updates over Server-Sent Events, with a slow poll as a safety net
  // (and as the only mechanism where EventSource is unavailable).
  useEffect(() => {
    loadUnreadCount();

    let source: EventSource | null = null;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      source = new EventSource("/api/notifications/stream");
      // (Re)connected: re-sync anything missed while disconnected.
      source.addEventListener("ready", () => {
        loadUnreadCount();
        if (isOpenRef.current) loadNotifications();
      });
      source.addEventListener("notification", (event) => {
        setUnreadCount((prev) => prev + 1);
        if (isOpenRef.current) loadNotifications();
        window.dispatchEvent(new Event(NEW_NOTIFICATION_EVENT));
        try {
          const data = JSON.parse((event as MessageEvent).data) as { message?: string };
          if (data.message) toast.info(data.message);
        } catch {
          // Ignore malformed payloads; the count is already updated.
        }
      });
      /** The browser reconnects by itself, except after an error answer such as 401 or 429. */
      source.addEventListener("error", (event) => {
        if ((event.target as EventSource).readyState !== EventSource.CLOSED) return;
        clearTimeout(reconnect);
        reconnect = setTimeout(connect, STREAM_RETRY_MS);
      });
    };
    if (typeof EventSource !== "undefined") connect();

    const interval = setInterval(() => {
      loadUnreadCount();
      if (isOpenRef.current) loadNotifications();
    }, source ? 120000 : 15000);

    const onFocus = () => {
      loadUnreadCount();
      if (isOpenRef.current) loadNotifications();
    };
    window.addEventListener("focus", onFocus);

    return () => {
      source?.close();
      clearTimeout(reconnect);
      clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [loadUnreadCount, loadNotifications]);

  // Reload when pathname changes (navigation)
  useEffect(() => {
    loadUnreadCount();
  }, [pathname, loadUnreadCount]);

  // Load notifications when popover is opened
  const handleOpenChange = (open: boolean) => {
    setIsOpen(open);
    if (open) {
      loadNotifications();
      loadUnreadCount();
    }
  };

  const openNotification = async ({ id, readAt, file }: NotificationItem) => {
    const fileId = file?.id;
    try {
      if (!readAt) {
        unwrap(await markAsRead({ notificationId: id }));
        setNotifications((prev) =>
          prev.map((n) => (n.id === id ? { ...n, readAt: new Date() } : n))
        );
        setUnreadCount((prev) => Math.max(0, prev - 1));
        router.refresh();
      }
      if (fileId) {
        router.push(`/files/${fileId}`);
      }
      setIsOpen(false);
    } catch (err) {
      toast.error(errorMessage(err, "Failed to mark notification as read"));
    }
  };

  const handleMarkAllRead = () => {
    startTransition(async () => {
      try {
        unwrap(await markAllRead());
        setNotifications((prev) =>
          prev.map((n) => ({ ...n, readAt: new Date() }))
        );
        setUnreadCount(0);
        toast.success("All notifications marked as read");
        router.refresh();
      } catch (err) {
        toast.error(errorMessage(err, "Failed to mark all notifications as read"));
      }
    });
  };

  return (
    <Popover open={isOpen} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative size-11 cursor-pointer rounded-full text-muted-foreground hover:bg-muted/80 hover:text-foreground md:size-9"
        >
          <BellIcon className="size-5" />
          {unreadCount > 0 && (
            <Badge
              variant="destructive"
              className="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center px-1 text-[10px] leading-none md:-top-0.5 md:-right-0.5"
              data-notifications-badge
            >
              {unreadCount > 99 ? "99+" : unreadCount}
            </Badge>
          )}
          <span className="sr-only">
            {unreadCount > 0
              ? `Notifications, ${unreadCount} unread`
              : "Notifications"}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[calc(100vw-1rem)] max-w-96 border border-border/80 p-0 shadow-lg"
        align="end"
        collisionPadding={8}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-border/85 bg-muted/40">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-sm">Notifications</span>
            {unreadCount > 0 && (
              <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                {unreadCount} unread
              </Badge>
            )}
          </div>
          {unreadCount > 0 && (
            <Button
              variant="ghost"
              size="sm"
              disabled={isPending}
              onClick={handleMarkAllRead}
              className="flex h-9 items-center gap-1 px-2 text-xs font-medium text-primary hover:text-primary/95 md:h-7"
            >
              {isPending ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <CheckIcon className="size-3" />
              )}
              Mark all read
            </Button>
          )}
        </div>

        <ScrollArea className="h-[min(320px,55dvh)] w-full">
          {loading ? (
            <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 text-muted-foreground" role="status">
              <Loader2 className="size-6 animate-spin text-primary/60" />
              <span className="text-xs">Loading notifications…</span>
            </div>
          ) : notifications.length === 0 ? (
            <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
              <BellIcon className="size-8 stroke-[1.5] text-muted-foreground/40" />
              <span className="text-sm font-medium">All caught up</span>
              <span className="text-xs text-muted-foreground/80 max-w-[200px]">
                You have no recent notifications.
              </span>
            </div>
          ) : (
            <div className="flex flex-col">
              {notifications.map((item) => {
                const isUnread = !item.readAt;
                return (
                  <button
                    type="button"
                    key={item.id}
                    onClick={() => openNotification(item)}
                    className={cn(
                      "group relative flex w-full cursor-pointer flex-col gap-1.5 border-b border-border/40 p-4 pl-5 text-left transition-colors outline-none hover:bg-muted/50 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset",
                      isUnread && "bg-primary/5 hover:bg-primary/10"
                    )}
                  >
                    {isUnread && (
                      <span className="absolute left-1.5 top-5 size-2 rounded-full bg-primary" />
                    )}
                    <div className="text-sm text-foreground leading-snug pr-4">
                      {item.message}
                    </div>
                    {item.file && (
                      <div className="flex min-w-0 items-center gap-1 text-xs font-medium text-primary group-hover:underline">
                        <FileIcon className="size-3 shrink-0" />
                        <span className="truncate">{item.file.displayName}</span>
                      </div>
                    )}
                    <div className="text-[10px] text-muted-foreground">
                      {formatRelativeDate(item.createdAt.toString())}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </ScrollArea>
        <div className="border-t border-border/60 p-2 text-center bg-muted/20">
          <Link
            href="/notifications"
            onClick={() => setIsOpen(false)}
            className="block w-full rounded-md py-2.5 text-xs font-medium text-primary hover:underline md:py-1.5"
          >
            View all notifications
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}
