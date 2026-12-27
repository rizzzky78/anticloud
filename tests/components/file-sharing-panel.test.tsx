import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { getFilePermissions, grantFileRole, revokeFileRole } from "@/actions/roles";
import { searchUsers } from "@/actions/users";
import { getFileGroupPermissions, listGroups } from "@/actions/groups";
import { FileSharingPanel } from "@/components/file-sharing-panel";
import { comboboxShowing, deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/roles", () => ({ getFilePermissions: vi.fn(), grantFileRole: vi.fn(), revokeFileRole: vi.fn() }));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/groups", () => ({
  getFileGroupPermissions: vi.fn(),
  grantGroupRole: vi.fn(),
  listGroups: vi.fn(),
  revokeGroupRole: vi.fn(),
}));

const OWNER = "u-owner";
const file = (over: Record<string, unknown> = {}) => ({
  id: "f1",
  displayName: "report.pdf",
  visibility: "PRIVATE" as const,
  isMentionRestricted: false,
  ownerId: OWNER,
  isReadOnly: false,
  ...over,
});
const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  email: `${id}@example.com`,
  image: null,
  username: null,
  role: "VIEWER",
  ...extra,
});
const permission = (over: Record<string, unknown> = {}) => ({
  id: "p1",
  fileId: "f1",
  userId: "u-bob",
  role: "VIEWER",
  expiresAt: null,
  user: person("u-bob", "Bob Builder", { username: "bob" }),
  grantedBy: { id: OWNER, name: "Olive Owner" },
  createdAt: new Date().toISOString(),
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([]));
  vi.mocked(listGroups).mockResolvedValue(ok([]));
  vi.mocked(getFilePermissions).mockResolvedValue(ok([]) as never);
  vi.mocked(searchUsers).mockResolvedValue(ok([]) as never);
});

type Props = Partial<React.ComponentProps<typeof FileSharingPanel>>;
function renderPanel(props: Props = {}) {
  return setup(
    <FileSharingPanel fileId="f1" file={file()} currentUserRole="VIEWER" currentUserId={OWNER} {...props} />,
  );
}

/** The grant form's Share button (the group panel below has its own). */
function grantShareButton() {
  return within(screen.getByText("Grant Access").parentElement!).getByRole("button", { name: /^Share$/ });
}

async function pickUser(user: ReturnType<typeof setup>["user"], query: string, name: string) {
  await user.click(screen.getByRole("button", { name: /Search by name, email, or username/ }));
  await user.type(await screen.findByPlaceholderText("Type name or email..."), query);
  await user.click(await screen.findByRole("option", { name: new RegExp(name) }));
}

describe("<FileSharingPanel>", () => {
  it("summarises private access and shows the empty grants state", async () => {
    renderPanel();
    expect(screen.getByText("Private Link")).toBeInTheDocument();
    expect(screen.getByText("Loading access grants...")).toBeInTheDocument();
    expect(await screen.findByText("No explicit user access grants exist for this file.")).toBeInTheDocument();
    expect(getFilePermissions).toHaveBeenCalledWith({ fileId: "f1" });
  });

  it("summarises public access and the mention gate", async () => {
    renderPanel({ file: file({ visibility: "PUBLIC", isMentionRestricted: true }) });
    expect(screen.getByText("Public Access Link")).toBeInTheDocument();
    expect(screen.getByText(/Only signed-in people who are mentioned on this file/)).toBeInTheDocument();
    expect(screen.getByText("Mention Gate On")).toBeInTheDocument();
    await screen.findByText(/No explicit user access/);
  });

  it("owners see visibility/config shortcuts and the grant form", async () => {
    const onOpenVisibility = vi.fn();
    const onOpenConfig = vi.fn();
    const { user } = renderPanel({ onOpenVisibility, onOpenConfig });
    await user.click(screen.getByRole("button", { name: "Change Visibility" }));
    await user.click(screen.getByRole("button", { name: /Config Gating/ }));
    expect(onOpenVisibility).toHaveBeenCalled();
    expect(onOpenConfig).toHaveBeenCalled();
    expect(screen.getByText("Grant Access")).toBeInTheDocument();
    expect(grantShareButton()).toBeDisabled();
    await screen.findByText(/No explicit user access/);
  });

  it("strangers (non-owner VIEWER) get a read-only view with role badges", async () => {
    vi.mocked(getFilePermissions).mockResolvedValue(ok([permission({ role: "EDITOR" })]) as never);
    renderPanel({ currentUserId: "u-stranger", onOpenVisibility: vi.fn() });
    expect(await screen.findByText("Bob Builder")).toBeInTheDocument();
    expect(screen.getByText("Editor")).toBeInTheDocument();
    expect(screen.getByText("@bob")).toBeInTheDocument();
    expect(screen.getByText("Granted by Olive Owner")).toBeInTheDocument();
    expect(screen.queryByText("Grant Access")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change Visibility" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Revoke access/ })).not.toBeInTheDocument();
  });

  it.each(["ADMIN", "SUPERADMIN"])("%s can manage any file", async (role) => {
    renderPanel({ currentUserId: "u-admin", currentUserRole: role });
    expect(screen.getByText("Grant Access")).toBeInTheDocument();
    await screen.findByText(/No explicit user access/);
  });

  it("the server-resolved manage right overrides the heuristic (file-level manager grant)", async () => {
    renderPanel({ currentUserId: "u-editor", canManageSharing: true });
    expect(screen.getByText("Grant Access")).toBeInTheDocument();
    await screen.findByText(/No explicit user access/);
  });

  it("a read-only lock does not block owners from sharing", async () => {
    renderPanel({ file: file({ isReadOnly: true }) });
    expect(screen.getByText("Grant Access")).toBeInTheDocument();
    await screen.findByText(/No explicit user access/);
  });

  it("an owner explicitly denied manage rights sees the read-only view", async () => {
    renderPanel({ canManageSharing: false });
    expect(screen.queryByText("Grant Access")).not.toBeInTheDocument();
    await screen.findByText(/No explicit user access/);
  });

  it("searches people, hides the owner and existing grantees, and grants a role with expiry", async () => {
    vi.mocked(getFilePermissions).mockResolvedValue(ok([permission()]) as never);
    vi.mocked(searchUsers).mockResolvedValue(
      ok([person(OWNER, "Olive Owner"), person("u-bob", "Bob Builder"), person("u-carol", "Carol Chen", { username: "carol" })]) as never,
    );
    const pending = deferred<never>();
    vi.mocked(grantFileRole).mockReturnValue(pending.promise);
    const onSuccess = vi.fn();
    const { user } = renderPanel({ onSuccess });
    await screen.findByText("Bob Builder");

    await user.click(screen.getByRole("button", { name: /Search by name, email, or username/ }));
    await user.type(await screen.findByPlaceholderText("Type name or email..."), "  c ");
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("Carol Chen@carol");
    expect(searchUsers).toHaveBeenLastCalledWith("c");
    await user.click(options[0]);

    expect(screen.getByRole("button", { name: /Carol Chen/ })).toBeInTheDocument();
    expect(screen.getByText(/Sharing with Carol Chen as/)).toHaveTextContent(
      "Sharing with Carol Chen as Viewer (View and download). They will be notified.",
    );
    const grantSection = screen.getByText("Grant Access").parentElement!;
    await user.click(comboboxShowing("Viewer", grantSection));
    await user.click(await screen.findByRole("option", { name: "Editor" }));
    await user.click(comboboxShowing("No expiry", grantSection));
    await user.click(await screen.findByRole("option", { name: "30 days" }));
    const before = Date.now();
    await user.click(grantShareButton());

    const arg = vi.mocked(grantFileRole).mock.calls[0][0] as { expiresAt: string };
    expect(arg).toMatchObject({ fileId: "f1", targetUserId: "u-carol", role: "EDITOR" });
    expect(Date.parse(arg.expiresAt) - before).toBeGreaterThanOrEqual(30 * 86_400_000);

    pending.resolve(ok({ success: true }) as never);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Shared with Carol Chen"));
    expect(onSuccess).toHaveBeenCalled();
    expect(getFilePermissions).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByRole("button", { name: /Search by name, email, or username/ })).toBeInTheDocument());
  });

  it("grants without expiry by default", async () => {
    vi.mocked(searchUsers).mockResolvedValue(ok([person("u-carol", "Carol Chen")]) as never);
    vi.mocked(grantFileRole).mockResolvedValue(ok({ success: true }) as never);
    const { user } = renderPanel();
    await screen.findByText(/No explicit user access/);
    await pickUser(user, "carol", "Carol Chen");
    await user.click(grantShareButton());
    expect(grantFileRole).toHaveBeenCalledWith({ fileId: "f1", targetUserId: "u-carol", role: "VIEWER", expiresAt: null });
  });

  it("toasts a failed grant", async () => {
    vi.mocked(searchUsers).mockResolvedValue(ok([person("u-carol", "Carol Chen")]) as never);
    vi.mocked(grantFileRole).mockResolvedValue(fail("FORBIDDEN", "Only managers can share"));
    const { user } = renderPanel();
    await screen.findByText(/No explicit user access/);
    await pickUser(user, "carol", "Carol Chen");
    await user.click(grantShareButton());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only managers can share"));
  });

  it("offers to email an unknown address when email sharing is available", async () => {
    const onInviteEmail = vi.fn();
    const { user } = renderPanel({ onInviteEmail });
    await screen.findByText(/No explicit user access/);
    await user.click(screen.getByRole("button", { name: /Search by name, email, or username/ }));
    await user.type(await screen.findByPlaceholderText("Type name or email..."), "guest@else.org");
    await user.click(await screen.findByRole("button", { name: "Send guest@else.org a link by email" }));
    expect(onInviteEmail).toHaveBeenCalledWith("guest@else.org");
  });

  it("says no users found without an invite option for non-emails", async () => {
    const { user } = renderPanel({ onInviteEmail: vi.fn() });
    await screen.findByText(/No explicit user access/);
    await user.click(screen.getByRole("button", { name: /Search by name, email, or username/ }));
    expect(screen.getByText("Type to search...")).toBeInTheDocument();
    await user.type(await screen.findByPlaceholderText("Type name or email..."), "zzz");
    expect(await screen.findByText("No users found")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /a link by email/ })).not.toBeInTheDocument();
  });

  it("changes a grantee's role, keeping the expiry", async () => {
    vi.mocked(getFilePermissions).mockResolvedValue(
      ok([permission({ expiresAt: "2030-05-01T00:00:00.000Z" })]) as never,
    );
    vi.mocked(grantFileRole).mockResolvedValue(ok({ success: true }) as never);
    const { user } = renderPanel();
    const name = await screen.findByText("Bob Builder");
    expect(screen.getByText(/^until /)).toBeInTheDocument();
    const row = name.closest(".flex-wrap.justify-between") as HTMLElement;
    await user.click(comboboxShowing("Viewer", row));
    await user.click(await screen.findByRole("option", { name: "Manager" }));
    expect(grantFileRole).toHaveBeenCalledWith({
      fileId: "f1",
      targetUserId: "u-bob",
      role: "ADMIN",
      expiresAt: "2030-05-01T00:00:00.000Z",
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Bob Builder is now Manager"));
  });

  it("toasts a failed role change", async () => {
    vi.mocked(getFilePermissions).mockResolvedValue(ok([permission()]) as never);
    vi.mocked(grantFileRole).mockResolvedValue(fail("FORBIDDEN", "Cannot change this grant"));
    const { user } = renderPanel();
    const row = (await screen.findByText("Bob Builder")).closest(".flex-wrap.justify-between") as HTMLElement;
    await user.click(comboboxShowing("Viewer", row));
    await user.click(await screen.findByRole("option", { name: "Editor" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Cannot change this grant"));
  });

  it("revokes a grant after confirmation", async () => {
    vi.mocked(getFilePermissions).mockResolvedValueOnce(ok([permission({ role: "EDITOR" })]) as never);
    vi.mocked(revokeFileRole).mockResolvedValue(ok({ success: true }) as never);
    const onSuccess = vi.fn();
    const { user } = renderPanel({ onSuccess });
    await user.click(await screen.findByRole("button", { name: "Revoke access for Bob Builder" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Revoke file access?" });
    expect(dialog).toHaveTextContent("revoke Editor access for Bob Builder");
    await user.click(within(dialog).getByRole("button", { name: "Revoke Access" }));
    expect(revokeFileRole).toHaveBeenCalledWith({ fileId: "f1", targetUserId: "u-bob" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Revoked access for Bob Builder"));
    expect(onSuccess).toHaveBeenCalled();
    expect(await screen.findByText(/No explicit user access/)).toBeInTheDocument();
  });

  it("toasts a failed revoke", async () => {
    vi.mocked(getFilePermissions).mockResolvedValue(ok([permission()]) as never);
    vi.mocked(revokeFileRole).mockResolvedValue(fail("NOT_FOUND", "Grant not found"));
    const { user } = renderPanel();
    await user.click(await screen.findByRole("button", { name: "Revoke access for Bob Builder" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke Access" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Grant not found"));
  });

  it("toasts when loading grants fails", async () => {
    vi.mocked(getFilePermissions).mockResolvedValue(fail("FORBIDDEN", "You cannot view sharing"));
    renderPanel();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You cannot view sharing"));
    expect(await screen.findByText(/No explicit user access/)).toBeInTheDocument();
  });
});
