import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { getNotifications, getUnreadCount, markAllRead, markAsRead } from "@/actions/notifications";
import { NotificationsPopover } from "@/components/notifications-popover";
import { routerMock } from "../helpers/next-runtime";
import { fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/notifications", () => ({
  getNotifications: vi.fn(),
  getUnreadCount: vi.fn(),
  markAllRead: vi.fn(),
  markAsRead: vi.fn(),
}));

/** Controllable EventSource: the component's live notification stream. */
class FakeEventSource {
  static last: FakeEventSource | null = null;
  url: string;
  closed = false;
  listeners: Record<string, ((e: MessageEvent) => void)[]> = {};
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data?: string) {
    act(() => this.listeners[type]?.forEach((fn) => fn({ data } as MessageEvent)));
  }
}

const note = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  type: "SHARE",
  message: `Message ${id}`,
  readAt: null,
  createdAt: new Date().toISOString(),
  file: { id: `file-${id}`, displayName: `doc-${id}.pdf` },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  FakeEventSource.last = null;
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.mocked(getUnreadCount).mockResolvedValue(ok(2));
  vi.mocked(getNotifications).mockResolvedValue(
    ok({ notifications: [note("n1"), note("n2", { readAt: new Date().toISOString(), file: null })] }) as never,
  );
});
afterEach(() => vi.unstubAllGlobals());

const bell = () => screen.getByRole("button", { name: /Notifications(, \d+ unread)?$/ });

describe("<NotificationsPopover>", () => {
  it("shows the unread count and subscribes to the stream", async () => {
    setup(<NotificationsPopover />);
    expect(await screen.findByRole("button", { name: /Notifications, 2 unread$/ })).toBeInTheDocument();
    expect(FakeEventSource.last?.url).toBe("/api/notifications/stream");
  });

  it("caps the badge at 99+", async () => {
    vi.mocked(getUnreadCount).mockResolvedValue(ok(150));
    setup(<NotificationsPopover />);
    expect(await screen.findByText("99+")).toBeInTheDocument();
  });

  it("opens with the ten latest notifications", async () => {
    const { user } = setup(<NotificationsPopover />);
    await screen.findByRole("button", { name: /Notifications, 2 unread$/ });
    await user.click(bell());
    expect(getNotifications).toHaveBeenCalledWith({ limit: 10 });
    expect(await screen.findByText("Message n1")).toBeInTheDocument();
    expect(screen.getByText("doc-n1.pdf")).toBeInTheDocument();
    expect(screen.getByText("2 unread")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View all notifications" })).toHaveAttribute("href", "/notifications");
  });

  it("shows an empty state", async () => {
    vi.mocked(getUnreadCount).mockResolvedValue(ok(0));
    vi.mocked(getNotifications).mockResolvedValue(ok({ notifications: [] }) as never);
    const { user } = setup(<NotificationsPopover />);
    await user.click(bell());
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Mark all read/ })).not.toBeInTheDocument();
  });

  it("marks one as read and opens its file", async () => {
    vi.mocked(markAsRead).mockResolvedValue(ok({}) as never);
    const { user } = setup(<NotificationsPopover />);
    await screen.findByRole("button", { name: /Notifications, 2 unread$/ });
    await user.click(bell());
    await user.click(await screen.findByRole("button", { name: /Message n1/ }));
    expect(markAsRead).toHaveBeenCalledWith({ notificationId: "n1" });
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files/file-n1"));
    expect(routerMock.refresh).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Notifications, 1 unread$/ })).toBeInTheDocument();
  });

  it("marks a file-less notification as read without navigating", async () => {
    vi.mocked(markAsRead).mockResolvedValue(ok({}) as never);
    vi.mocked(getNotifications).mockResolvedValue(ok({ notifications: [note("n2", { file: null })] }) as never);
    const { user } = setup(<NotificationsPopover />);
    await user.click(bell());
    await user.click(await screen.findByRole("button", { name: /Message n2/ }));
    await waitFor(() => expect(routerMock.refresh).toHaveBeenCalled());
    expect(markAsRead).toHaveBeenCalledWith({ notificationId: "n2" });
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it("does not mark an already read notification again", async () => {
    const { user } = setup(<NotificationsPopover />);
    await user.click(bell());
    await user.click(await screen.findByRole("button", { name: /Message n2/ }));
    await waitFor(() => expect(screen.queryByText("Message n2")).not.toBeInTheDocument());
    expect(markAsRead).not.toHaveBeenCalled();
    expect(routerMock.refresh).not.toHaveBeenCalled();
  });

  it("toasts a failed mark-as-read", async () => {
    vi.mocked(markAsRead).mockResolvedValue(fail("NOT_FOUND", "Notification not found"));
    const { user } = setup(<NotificationsPopover />);
    await user.click(bell());
    await user.click(await screen.findByRole("button", { name: /Message n1/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Notification not found"));
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it("marks all as read", async () => {
    vi.mocked(markAllRead).mockResolvedValue(ok({}) as never);
    const { user } = setup(<NotificationsPopover />);
    await screen.findByRole("button", { name: /Notifications, 2 unread$/ });
    await user.click(bell());
    await user.click(await screen.findByRole("button", { name: /Mark all read/ }));
    expect(markAllRead).toHaveBeenCalled();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("All notifications marked as read"));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Notifications$/ })).toBeInTheDocument());
  });

  it("toasts a failed mark-all", async () => {
    vi.mocked(markAllRead).mockResolvedValue(fail("INTERNAL", "Something went wrong"));
    const { user } = setup(<NotificationsPopover />);
    await screen.findByRole("button", { name: /Notifications, 2 unread$/ });
    await user.click(bell());
    await user.click(await screen.findByRole("button", { name: /Mark all read/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Something went wrong"));
  });

  it("bumps the count and toasts live notifications, reloading the open list", async () => {
    const { user } = setup(<NotificationsPopover />);
    await screen.findByRole("button", { name: /Notifications, 2 unread$/ });
    FakeEventSource.last!.emit("notification", JSON.stringify({ message: "Bob shared a file" }));
    expect(toast.info).toHaveBeenCalledWith("Bob shared a file");
    expect(screen.getByRole("button", { name: /Notifications, 3 unread$/ })).toBeInTheDocument();
    FakeEventSource.last!.emit("notification", "not json");
    expect(screen.getByRole("button", { name: /Notifications, 4 unread$/ })).toBeInTheDocument();

    await user.click(bell());
    await screen.findByText("Message n1");
    const before = vi.mocked(getNotifications).mock.calls.length;
    FakeEventSource.last!.emit("notification", "{}");
    await waitFor(() => expect(getNotifications).toHaveBeenCalledTimes(before + 1));
  });

  it("re-syncs on stream reconnect and window focus; closes the stream on unmount", async () => {
    const { unmount } = setup(<NotificationsPopover />);
    await waitFor(() => expect(getUnreadCount).toHaveBeenCalled());
    const n = vi.mocked(getUnreadCount).mock.calls.length;
    FakeEventSource.last!.emit("ready");
    fireEvent.focus(window);
    await waitFor(() => expect(getUnreadCount).toHaveBeenCalledTimes(n + 2));
    const es = FakeEventSource.last!;
    unmount();
    expect(es.closed).toBe(true);
  });

  it("logs failed loads without crashing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getUnreadCount).mockResolvedValue(fail("UNAUTHORIZED", "no"));
    vi.mocked(getNotifications).mockResolvedValue(fail("UNAUTHORIZED", "no"));
    const { user } = setup(<NotificationsPopover />);
    await user.click(bell());
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    expect(err).toHaveBeenCalled();
  });
});
