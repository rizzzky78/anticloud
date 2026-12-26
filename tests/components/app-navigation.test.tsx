import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { Home, Settings2 } from "lucide-react";
import { getJob } from "@/actions/jobs";
import { getNotifications, getUnreadCount } from "@/actions/notifications";
import { search } from "@/actions/search";
import { checkUploadTarget } from "@/actions/folders";
import { signOut, useSession } from "@/lib/auth-client";
import { AppSidebar } from "@/components/app-sidebar";
import { JobsProvider } from "@/components/jobs-context";
import { NavMain } from "@/components/nav-main";
import { NavSecondary } from "@/components/nav-secondary";
import { NavUser } from "@/components/nav-user";
import { PageHeader } from "@/components/page-header";
import { SiteHeader } from "@/components/site-header";
import { ThemeProvider } from "@/components/theme-provider";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ok, setup } from "../helpers/components-render";
import { navigationState, routerMock } from "../helpers/next-runtime";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({ signOut: vi.fn(), useSession: vi.fn() }));
vi.mock("@/actions/jobs", () => ({ getJob: vi.fn() }));
vi.mock("@/actions/search", () => ({ search: vi.fn() }));
// Upload dialog's destination picker: folder list + live permission check.
vi.mock("@/actions/folders", () => ({
  listFolderTargets: vi.fn(async () => ({ ok: true, data: ["/", "/docs", "/docs/2026"] })),
  checkUploadTarget: vi.fn(async ({ path }: { path: string }) => ({
    ok: true,
    data: { path, ok: true, message: null, willCreate: false, isolated: false, dedicatedTo: null },
  })),
}));
vi.mock("@/actions/notifications", () => ({
  getNotifications: vi.fn(),
  getUnreadCount: vi.fn(),
  markAsRead: vi.fn(),
  markAllRead: vi.fn(),
}));

// vaul (JobsDrawer) captures the pointer on press; jsdom lacks the API.
Element.prototype.setPointerCapture ??= () => {};

const USER_ID = "user-1";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.documentElement.className = "";
  vi.mocked(useSession).mockReturnValue({ data: { user: { id: USER_ID } } } as never);
  vi.mocked(getUnreadCount).mockResolvedValue(ok(0));
  vi.mocked(getNotifications).mockResolvedValue(ok({ notifications: [] }) as never);
  vi.mocked(search).mockResolvedValue(ok({ results: [] }) as never);
});

function withSidebar(ui: React.ReactElement) {
  return setup(
    <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} disableTransitionOnChange>
      <TooltipProvider>
        <SidebarProvider>{ui}</SidebarProvider>
      </TooltipProvider>
    </ThemeProvider>,
  );
}

const activeLinks = () =>
  [...document.querySelectorAll<HTMLElement>('[data-sidebar="menu-button"][data-active="true"]')].map(
    (el) => el.textContent?.trim(),
  );

describe("<NavMain>", () => {
  const items = [
    { title: "Files", url: "/files", icon: <Home /> },
    { title: "Shared", url: "/shared" },
  ];

  it("links every item", () => {
    withSidebar(<NavMain items={items} />);
    expect(screen.getByRole("link", { name: "Files" })).toHaveAttribute("href", "/files");
    expect(screen.getByRole("link", { name: "Shared" })).toHaveAttribute("href", "/shared");
  });

  it("marks the exact route and its sub-routes active", () => {
    navigationState.pathname = "/files/abc";
    withSidebar(<NavMain items={items} />);
    expect(activeLinks()).toEqual(["Files"]);
  });

  it("does not treat a shared prefix as a sub-route", () => {
    navigationState.pathname = "/filesystem";
    withSidebar(<NavMain items={items} />);
    expect(activeLinks()).toEqual([]);
  });
});

describe("<NavSecondary>", () => {
  it("marks only the exact route active", () => {
    navigationState.pathname = "/settings";
    const { unmount } = withSidebar(<NavSecondary items={[{ title: "Settings", url: "/settings", icon: <Settings2 /> }]} />);
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings");
    expect(activeLinks()).toEqual(["Settings"]);
    unmount();

    navigationState.pathname = "/settings/security";
    withSidebar(<NavSecondary items={[{ title: "Settings", url: "/settings", icon: <Settings2 /> }]} />);
    expect(activeLinks()).toEqual([]);
  });
});

describe("<NavUser>", () => {
  const user = { name: "ana maria lima", email: "ana@example.com", avatar: "" };

  /**
   * Open a submenu of the user menu with the keyboard; resolves to the
   * submenu's own menu element. (Radix's pointer-grace logic needs layout
   * rects jsdom does not have, so pointer moves would close the submenu.)
   */
  async function openSubmenu(u: ReturnType<typeof setup>["user"], menu: HTMLElement, name: string) {
    act(() => within(menu).getByRole("menuitem", { name }).focus());
    await u.keyboard("{ArrowRight}");
    await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(2));
    return screen.getAllByRole("menu")[1];
  }

  /** Choose a radio item of an open submenu with the keyboard. */
  async function choose(u: ReturnType<typeof setup>["user"], sub: HTMLElement, name: string) {
    act(() => within(sub).getByRole("menuitemradio", { name }).focus());
    await u.keyboard("{Enter}");
  }

  async function openMenu() {
    const utils = withSidebar(<NavUser user={user} />);
    await utils.user.click(screen.getByRole("button", { name: /ana maria lima/ }));
    return { ...utils, menu: await screen.findByRole("menu") };
  }

  it("shows the name, email and two-letter initials", () => {
    withSidebar(<NavUser user={user} />);
    const trigger = screen.getByRole("button", { name: /ana maria lima/ });
    expect(trigger).toHaveTextContent("AM");
    expect(trigger).toHaveTextContent("ana@example.com");
  });

  it("links to account settings and notifications", async () => {
    const { menu } = await openMenu();
    expect(within(menu).getByRole("menuitem", { name: "Account" })).toHaveAttribute("href", "/settings");
    expect(within(menu).getByRole("menuitem", { name: "Notifications" })).toHaveAttribute("href", "/notifications");
  });

  it.each([
    ["Dark", "dark"],
    ["Light", "light"],
    ["System", "system"],
  ])("switches the theme to %s", async (label, value) => {
    const { user: u, menu } = await openMenu();
    const sub = await openSubmenu(u, menu, "Theme");
    await choose(u, sub, label);
    await waitFor(() => expect(localStorage.getItem("theme")).toBe(value));
  });

  it("marks the active theme and applies the dark class to the document", async () => {
    const { user: u, menu } = await openMenu();
    const sub = await openSubmenu(u, menu, "Theme");
    expect(within(sub).getByRole("menuitemradio", { name: "Light" })).toHaveAttribute("aria-checked", "true");
    await choose(u, sub, "Dark");
    await waitFor(() => expect(document.documentElement).toHaveClass("dark"));
  });

  it("applies and persists a color palette for the current mode", async () => {
    const { user: u, menu } = await openMenu();
    const sub = await openSubmenu(u, menu, "Color palette");
    expect(within(sub).getByText("Light mode palette")).toBeInTheDocument();
    expect(within(sub).getByRole("menuitemradio", { name: "Classic" })).toHaveAttribute("aria-checked", "true");
    await choose(u, sub, "Evergreen");
    expect(document.documentElement).toHaveAttribute("data-palette-light", "evergreen");
    expect(localStorage.getItem("anticloud-palette-light")).toBe("evergreen");
    document.documentElement.removeAttribute("data-palette-light");
  });

  it("signs out, then goes to the sign-in page and refreshes", async () => {
    vi.mocked(signOut).mockResolvedValue({ data: { success: true }, error: null } as never);
    const { user: u, menu } = await openMenu();
    await u.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/sign-in"));
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(routerMock.refresh).toHaveBeenCalled();
  });
});

describe("<AppSidebar>", () => {
  const base = { id: USER_ID, name: "Ana Lima", email: "ana@example.com", image: null };

  it("lists the main navigation and settings for every user", () => {
    withSidebar(<AppSidebar user={{ ...base, role: "VIEWER" }} />);
    expect(screen.getByRole("link", { name: "Anticloud" })).toHaveAttribute("href", "/files");
    const expected: [string, string][] = [
      ["Files", "/files"],
      ["Recent", "/recent"],
      ["Starred", "/starred"],
      ["Shared", "/shared"],
      ["Groups", "/groups"],
      ["Search", "/search"],
      ["Notifications", "/notifications"],
      ["Recycle Bin", "/trash"],
      ["Storage", "/storage"],
      ["Public files", "/public"],
      ["Settings", "/settings"],
    ];
    for (const [name, href] of expected) {
      expect(screen.getByRole("link", { name })).toHaveAttribute("href", href);
    }
  });

  it.each(["VIEWER", "GUEST", null])("hides the Admin section for role %s", (role) => {
    withSidebar(<AppSidebar user={{ ...base, role }} />);
    expect(screen.queryByText("Admin")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Users & Roles" })).not.toBeInTheDocument();
  });

  it("shows ADMIN only the user administration", () => {
    withSidebar(<AppSidebar user={{ ...base, role: "ADMIN" }} />);
    expect(screen.getByRole("link", { name: "Users & Roles" })).toHaveAttribute("href", "/admin/users");
    expect(screen.getAllByRole("link", { name: "Recycle Bin" }).map((l) => l.getAttribute("href"))).toEqual(["/trash"]);
    for (const name of ["Jobs", "Quarantine", "Audit"]) {
      expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
    }
  });

  it("shows every admin page to SUPERADMIN", () => {
    navigationState.pathname = "/admin/jobs/123";
    withSidebar(<AppSidebar user={{ ...base, role: "SUPERADMIN" }} />);
    expect(screen.getByText("Admin")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Users & Roles" })).toHaveAttribute("href", "/admin/users");
    expect(screen.getAllByRole("link", { name: "Recycle Bin" }).map((l) => l.getAttribute("href"))).toEqual([
      "/trash",
      "/admin/recycle-bin",
    ]);
    expect(screen.getByRole("link", { name: "Audit" })).toHaveAttribute("href", "/admin/audit");
    expect(activeLinks()).toEqual(["Jobs"]);
  });

  it("links the image tools for signed-in users", () => {
    navigationState.pathname = "/tools/compress";
    withSidebar(<AppSidebar user={{ ...base, role: "VIEWER" }} />);
    expect(screen.getByRole("link", { name: "Compress images" })).toHaveAttribute("href", "/tools/compress");
    expect(screen.getByRole("link", { name: "Remove background" })).toHaveAttribute("href", "/tools/remove-background");
    expect(activeLinks()).toEqual(["Compress images"]);
  });

  it("opens the upload dialog targeting the current folder", async () => {
    navigationState.searchParams = new URLSearchParams("folderPath=%2Fdocs%2F2026");
    const { user } = withSidebar(<AppSidebar user={{ ...base, role: "VIEWER" }} />);
    await user.click(screen.getByRole("button", { name: "Upload File" }));
    const dialog = await screen.findByRole("dialog", { name: "Upload Files" });
    expect(within(dialog).getByRole("combobox", { name: /Destination folder/ })).toHaveTextContent("/docs/2026");
    await waitFor(() => expect(checkUploadTarget).toHaveBeenCalledWith({ path: "/docs/2026" }));
  });

  it("keeps the layout for guests but disables or hides account-only parts", () => {
    withSidebar(<AppSidebar user={null} />);
    expect(screen.getByRole("link", { name: "Anticloud" })).toHaveAttribute("href", "/public");
    expect(screen.getByRole("link", { name: "Public files" })).toHaveAttribute("href", "/public");
    for (const name of ["Files", "Recent", "Starred", "Shared", "Search", "Recycle Bin", "Storage", "Compress images", "Remove background"]) {
      expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    expect(screen.getByRole("button", { name: "Upload File" })).toBeDisabled();
    expect(screen.queryByRole("link", { name: "Settings" })).not.toBeInTheDocument();
    expect(screen.queryByText("Admin")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
    expect(screen.getByRole("link", { name: "Create account" })).toHaveAttribute("href", "/sign-up");
  });

  it("uploads to the root folder when none is selected", async () => {
    const { user } = withSidebar(<AppSidebar user={{ ...base, role: "VIEWER" }} />);
    await user.click(screen.getByRole("button", { name: "Upload File" }));
    const dialog = await screen.findByRole("dialog", { name: "Upload Files" });
    expect(within(dialog).getByRole("combobox", { name: /Destination folder/ })).toHaveTextContent("/");
    await waitFor(() => expect(checkUploadTarget).toHaveBeenCalledWith({ path: "/" }));
  });
});

describe("<SiteHeader>", () => {
  function renderHeader() {
    return withSidebar(
      <JobsProvider>
        <SiteHeader />
      </JobsProvider>,
    );
  }

  it("exposes search with its keyboard shortcut and opens the command palette", async () => {
    const { user } = renderHeader();
    const searchButton = screen.getByRole("button", { name: "Search files" });
    expect(searchButton).toHaveAttribute("aria-keyshortcuts", "Meta+K Control+K");
    await user.click(searchButton);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("disables search and hides notifications and tasks for guests", () => {
    withSidebar(
      <JobsProvider>
        <SiteHeader guest />
      </JobsProvider>,
    );
    expect(screen.getByRole("button", { name: "Sign in to search" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /^Notifications/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Tasks console" })).not.toBeInTheDocument();
  });

  it("toggles the sidebar and renders the notifications bell", async () => {
    renderHeader();
    expect(screen.getByRole("button", { name: "Toggle Sidebar" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /^Notifications/ })).toBeInTheDocument();
  });

  it("opens the task console", async () => {
    const { user } = renderHeader();
    await user.click(screen.getByRole("button", { name: "Tasks console" }));
    expect(await screen.findByRole("dialog", { name: "Task Console" })).toBeInTheDocument();
  });

  it("announces how many background tasks are running", async () => {
    localStorage.setItem(`anticloud:recent-jobs:${USER_ID}`, JSON.stringify(["j1", "j2", "j3"]));
    const base = { type: "BULK_ARCHIVE", attempts: 0, maxAttempts: 3, error: null, result: null, startedAt: null, completedAt: null, createdAt: "2026-12-03T00:00:00.000Z" };
    const statuses: Record<string, string> = { j1: "RUNNING", j2: "PENDING", j3: "COMPLETED" };
    vi.mocked(getJob).mockImplementation(async (input: unknown) => {
      const { jobId } = input as { jobId: string };
      return ok({ ...base, id: jobId, status: statuses[jobId] }) as never;
    });
    renderHeader();
    expect(await screen.findByRole("button", { name: "Tasks console, 2 running" })).toBeInTheDocument();
  });
});

describe("<PageHeader>", () => {
  it("renders the title as the page heading with optional parts", () => {
    render(
      <PageHeader
        title="Files"
        description="Everything you can open"
        icon={<Home data-testid="icon" />}
        eyebrow={<nav aria-label="Breadcrumb">Home</nav>}
        actions={<button>New folder</button>}
        className="mb-4"
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Files" })).toBeInTheDocument();
    expect(screen.getByText("Everything you can open")).toBeInTheDocument();
    expect(screen.getByTestId("icon")).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New folder" })).toBeInTheDocument();
  });

  it("omits description, icon and actions when not given", () => {
    const { container } = render(<PageHeader title="Trash" />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Trash");
    expect(container.querySelector("p")).toBeNull();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
