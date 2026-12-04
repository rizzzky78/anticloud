import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { searchUsers } from "@/actions/users";
import { listGroups } from "@/actions/groups";
import { listFolderShares, revokeFolderShare, shareFolder, type FolderShareItem } from "@/actions/folders";
import { getShareEmailEnabled, listShareLinks } from "@/actions/share-links";
import { FolderShareDialog } from "@/components/folder-share-dialog";
import { comboboxShowing, deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/groups", () => ({ listGroups: vi.fn() }));
vi.mock("@/actions/folders", () => ({ listFolderShares: vi.fn(), revokeFolderShare: vi.fn(), shareFolder: vi.fn() }));
vi.mock("@/actions/share-links", () => ({
  createShareLink: vi.fn(),
  getShareLinkActivity: vi.fn(),
  listShareLinks: vi.fn(),
  regenerateShareLink: vi.fn(),
  resendShareEmail: vi.fn(),
  revokeShareLink: vi.fn(),
  updateShareLink: vi.fn(),
  getShareEmailEnabled: vi.fn(),
  shareByEmail: vi.fn(),
}));

const share = (over: Partial<FolderShareItem> = {}): FolderShareItem => ({
  id: "s1",
  kind: "user",
  targetId: "u-bob",
  name: "Bob Builder",
  detail: "bob@example.com",
  role: "VIEWER",
  expiresAt: null,
  grantedBy: "Alice",
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listFolderShares).mockResolvedValue(ok([]));
  vi.mocked(listGroups).mockResolvedValue(
    ok([{ id: "g1", name: "Finance", description: null, memberCount: 4, isMember: true, isManager: false }]),
  );
  vi.mocked(searchUsers).mockResolvedValue(ok([]) as never);
  vi.mocked(listShareLinks).mockResolvedValue(ok([]));
  vi.mocked(getShareEmailEnabled).mockResolvedValue(ok(true));
});

function renderDialog(path = "/projects/q3") {
  const onOpenChange = vi.fn();
  return { onOpenChange, ...setup(<FolderShareDialog path={path} open onOpenChange={onOpenChange} />) };
}

const panel = () => screen.getByRole("tabpanel");
const shareButton = () => within(panel()).getByRole("button", { name: "Share" });

describe("<FolderShareDialog>", () => {
  it("shows the folder path, four tabs and an empty access list", async () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "Share folder" });
    expect(dialog).toHaveTextContent("/projects/q3");
    expect(within(dialog).getAllByRole("tab").map((t) => t.textContent)).toEqual(["People", "Links", "Requests", "Email"]);
    expect(await screen.findByText("This folder is not shared yet.")).toBeInTheDocument();
    expect(listFolderShares).toHaveBeenCalledWith({ path: "/projects/q3" });
    expect(shareButton()).toBeDisabled();
  });

  it("searches people after two characters and shares with the chosen user, role and expiry", async () => {
    vi.mocked(searchUsers).mockResolvedValue(
      ok([{ id: "u-carol", name: "Carol Chen", username: "carol", email: "c@x.io" }]) as never,
    );
    const pending = deferred<never>();
    vi.mocked(shareFolder).mockReturnValue(pending.promise);
    const { user } = renderDialog();
    await screen.findByText("This folder is not shared yet.");
    const search = screen.getByPlaceholderText("Search people by name, email or username...");
    await user.type(search, "c");
    await new Promise((r) => setTimeout(r, 300));
    expect(searchUsers).not.toHaveBeenCalled();
    await user.type(search, "ar");
    await user.click(await screen.findByRole("button", { name: /Carol Chen\s*@carol/ }));
    expect(searchUsers).toHaveBeenCalledWith("car");

    expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
    await user.click(comboboxShowing("Viewer", panel()));
    await user.click(await screen.findByRole("option", { name: "Manager" }));
    await user.click(comboboxShowing("No expiry", panel()));
    await user.click(await screen.findByRole("option", { name: "90 days" }));
    const before = Date.now();
    await user.click(shareButton());

    const arg = vi.mocked(shareFolder).mock.calls[0][0] as { expiresAt: string };
    expect(arg).toMatchObject({ path: "/projects/q3", targetType: "user", targetId: "u-carol", role: "ADMIN" });
    expect(Date.parse(arg.expiresAt) - before).toBeGreaterThanOrEqual(90 * 86_400_000);

    vi.mocked(listFolderShares).mockResolvedValue(ok([share({ id: "s2", targetId: "u-carol", name: "Carol Chen", role: "ADMIN" })]));
    pending.resolve(ok({ success: true }) as never);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Shared with Carol Chen"));
    expect(await screen.findByText("Carol Chen")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Search people by name, email or username...")).toHaveValue("");
  });

  it("shares with a group picked from the list", async () => {
    vi.mocked(shareFolder).mockResolvedValue(ok({ success: true }) as never);
    const { user } = renderDialog();
    await screen.findByText("This folder is not shared yet.");
    await user.click(comboboxShowing("…or choose a group"));
    await user.click(await screen.findByRole("option", { name: "Finance (4)" }));
    await user.click(shareButton());
    expect(shareFolder).toHaveBeenCalledWith({
      path: "/projects/q3",
      targetType: "group",
      targetId: "g1",
      role: "VIEWER",
      expiresAt: null,
    });
  });

  it("'Change' clears the chosen target", async () => {
    const { user } = renderDialog();
    await screen.findByText("This folder is not shared yet.");
    await user.click(comboboxShowing("…or choose a group"));
    await user.click(await screen.findByRole("option", { name: "Finance (4)" }));
    await user.click(screen.getByRole("button", { name: "Change" }));
    expect(screen.getByPlaceholderText("Search people by name, email or username...")).toBeInTheDocument();
    expect(shareButton()).toBeDisabled();
  });

  it("offers an email invite for an unknown address, switching to the Email tab with it filled in", async () => {
    const { user } = renderDialog();
    await screen.findByText("This folder is not shared yet.");
    await user.type(screen.getByPlaceholderText("Search people by name, email or username..."), "guest@else.org");
    await user.click(await screen.findByRole("button", { name: /send guest@else.org a link by email/ }));
    expect(screen.getByRole("tab", { name: "Email" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("button", { name: "Remove guest@else.org" })).toBeInTheDocument();
  });

  it("lists shares with details, changes a role and revokes", async () => {
    vi.mocked(listFolderShares).mockResolvedValue(
      ok([share({ expiresAt: "2030-01-01T00:00:00.000Z" }), share({ id: "s2", kind: "group", targetId: "g1", name: "Finance", detail: "4 members", role: "EDITOR" })]),
    );
    vi.mocked(shareFolder).mockResolvedValue(ok({ success: true }) as never);
    vi.mocked(revokeFolderShare).mockResolvedValue(ok({ success: true }) as never);
    const { user } = renderDialog();
    const bob = (await screen.findByText("Bob Builder")).closest("li")!;
    expect(bob).toHaveTextContent(/bob@example.com · until/);

    const finance = screen.getByText("Finance", { selector: "span" }).closest("li")!;
    await user.click(comboboxShowing("Editor", finance));
    await user.click(await screen.findByRole("option", { name: "Viewer" }));
    expect(shareFolder).toHaveBeenCalledWith({
      path: "/projects/q3",
      targetType: "group",
      targetId: "g1",
      role: "VIEWER",
      expiresAt: null,
    });

    await waitFor(() => expect(within(bob).getByRole("button", { name: "Stop sharing with Bob Builder" })).toBeEnabled());
    await user.click(within(bob).getByRole("button", { name: "Stop sharing with Bob Builder" }));
    expect(revokeFolderShare).toHaveBeenCalledWith({ shareId: "s1" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Stopped sharing with Bob Builder"));
  });

  it("toasts a load failure (and, since both load together, offers no group picker)", async () => {
    vi.mocked(listFolderShares).mockResolvedValue(fail("FORBIDDEN", "Only folder managers can share"));
    renderDialog();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only folder managers can share"));
    expect(await screen.findByText("This folder is not shared yet.")).toBeInTheDocument();
    expect(screen.queryByText("…or choose a group")).not.toBeInTheDocument();
  });

  it("toasts a failed share", async () => {
    vi.mocked(shareFolder).mockResolvedValue(fail("BAD_REQUEST", "Expiry must be in the future"));
    const { user } = renderDialog();
    await screen.findByText("This folder is not shared yet.");
    await user.click(comboboxShowing("…or choose a group"));
    await user.click(await screen.findByRole("option", { name: "Finance (4)" }));
    await user.click(shareButton());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Expiry must be in the future"));
    expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
  });

  it("toasts a failed revoke", async () => {
    vi.mocked(listFolderShares).mockResolvedValue(ok([share()]));
    vi.mocked(revokeFolderShare).mockResolvedValue(fail("NOT_FOUND", "Share not found"));
    const { user } = renderDialog();
    await user.click(await screen.findByRole("button", { name: "Stop sharing with Bob Builder" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Share not found"));
  });

  it("links and requests tabs load folder links of the right kind", async () => {
    const { user } = renderDialog();
    await user.click(screen.getByRole("tab", { name: "Links" }));
    await waitFor(() => expect(listShareLinks).toHaveBeenCalledWith({ folderPath: "/projects/q3", kind: "FOLDER" }));
    expect(screen.getByText("Anyone with the link can browse this folder and everything in it without an account.")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Requests" }));
    await waitFor(() => expect(listShareLinks).toHaveBeenCalledWith({ folderPath: "/projects/q3", kind: "REQUEST" }));
  });

  it("returns to the People tab when reopened", async () => {
    const { user, rerender, onOpenChange } = renderDialog();
    await user.click(screen.getByRole("tab", { name: "Links" }));
    rerender(<FolderShareDialog path="/projects/q3" open={false} onOpenChange={onOpenChange} />);
    rerender(<FolderShareDialog path="/projects/q3" open onOpenChange={onOpenChange} />);
    expect(await screen.findByRole("tab", { name: "People" })).toHaveAttribute("aria-selected", "true");
  });
});
