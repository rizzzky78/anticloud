import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import {
  getFileGroupPermissions,
  grantGroupRole,
  listGroups,
  revokeGroupRole,
  type FileGroupGrant,
  type GroupSummary,
} from "@/actions/groups";
import { GroupSharesPanel } from "@/components/group-shares-panel";
import { comboboxShowing, deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/groups", () => ({
  getFileGroupPermissions: vi.fn(),
  grantGroupRole: vi.fn(),
  listGroups: vi.fn(),
  revokeGroupRole: vi.fn(),
}));

const group = (id: string, name: string, memberCount = 3): GroupSummary => ({
  id,
  name,
  description: null,
  memberCount,
  isMember: true,
  isManager: false,
});
const grant = (over: Partial<FileGroupGrant> = {}): FileGroupGrant => ({
  id: "gp1",
  groupId: "g1",
  groupName: "Finance",
  memberCount: 1,
  role: "VIEWER",
  expiresAt: null,
  grantedBy: "Alice",
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listGroups).mockResolvedValue(ok([group("g1", "Finance"), group("g2", "Legal", 5)]));
});

describe("<GroupSharesPanel>", () => {
  it("lists existing group shares for a manager, offering only unshared groups", async () => {
    vi.mocked(getFileGroupPermissions).mockResolvedValue(
      ok([grant({ expiresAt: "2030-01-02T00:00:00.000Z" })]),
    );
    const { user } = setup(<GroupSharesPanel fileId="f1" canManage />);
    expect(screen.getByText("Loading group shares…")).toBeInTheDocument();
    expect(getFileGroupPermissions).toHaveBeenCalledWith({ fileId: "f1" });
    const item = (await screen.findByText("Finance")).closest("li")!;
    expect(item).toHaveTextContent(/1 member · shared by Alice · until/);
    expect(within(item).getByRole("button", { name: "Stop sharing with Finance" })).toBeInTheDocument();

    await user.click(comboboxShowing("Choose a group"));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Legal (5)"]);
  });

  it("shares with a group using the chosen role and expiry", async () => {
    vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([]));
    const pending = deferred<never>();
    vi.mocked(grantGroupRole).mockReturnValue(pending.promise);
    const onChanged = vi.fn();
    const { user } = setup(<GroupSharesPanel fileId="f1" canManage onChanged={onChanged} />);
    expect(await screen.findByText("Not shared with any group.")).toBeInTheDocument();
    const shareBtn = screen.getByRole("button", { name: "Share" });
    expect(shareBtn).toBeDisabled();

    await user.click(comboboxShowing("Choose a group"));
    await user.click(await screen.findByRole("option", { name: "Legal (5)" }));
    await user.click(comboboxShowing("Viewer"));
    await user.click(await screen.findByRole("option", { name: "Editor" }));
    await user.click(comboboxShowing("No expiry"));
    await user.click(await screen.findByRole("option", { name: "7 days" }));
    const before = Date.now();
    await user.click(shareBtn);

    const call = vi.mocked(grantGroupRole).mock.calls[0][0] as { expiresAt: string };
    expect(call).toMatchObject({ fileId: "f1", groupId: "g2", role: "EDITOR" });
    expect(Date.parse(call.expiresAt) - before).toBeGreaterThanOrEqual(7 * 86_400_000);
    expect(Date.parse(call.expiresAt) - Date.now()).toBeLessThanOrEqual(7 * 86_400_000);

    vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([grant({ groupId: "g2", groupName: "Legal", role: "EDITOR" })]));
    pending.resolve(ok({ success: true }) as never);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Group access updated"));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(await screen.findByText("Legal")).toBeInTheDocument();
    expect(getFileGroupPermissions).toHaveBeenCalledTimes(2);
  });

  it("changes an existing group's role, keeping its expiry", async () => {
    vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([grant({ expiresAt: "2030-01-02T00:00:00.000Z" })]));
    vi.mocked(grantGroupRole).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<GroupSharesPanel fileId="f1" canManage />);
    const item = (await screen.findByText("Finance")).closest("li")!;
    await user.click(comboboxShowing("Viewer", item));
    await user.click(await screen.findByRole("option", { name: "Manager" }));
    expect(grantGroupRole).toHaveBeenCalledWith({
      fileId: "f1",
      groupId: "g1",
      role: "ADMIN",
      expiresAt: "2030-01-02T00:00:00.000Z",
    });
  });

  it("stops sharing with a group", async () => {
    vi.mocked(getFileGroupPermissions).mockResolvedValueOnce(ok([grant()])).mockResolvedValueOnce(ok([]));
    vi.mocked(revokeGroupRole).mockResolvedValue(ok({ success: true }) as never);
    const onChanged = vi.fn();
    const { user } = setup(<GroupSharesPanel fileId="f1" canManage onChanged={onChanged} />);
    await user.click(await screen.findByRole("button", { name: "Stop sharing with Finance" }));
    expect(revokeGroupRole).toHaveBeenCalledWith({ fileId: "f1", groupId: "g1" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Stopped sharing with Finance"));
    expect(await screen.findByText("Not shared with any group.")).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
  });

  it("toasts failed share and revoke", async () => {
    vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([grant()]));
    vi.mocked(revokeGroupRole).mockResolvedValue(fail("FORBIDDEN", "Only managers can change sharing"));
    vi.mocked(grantGroupRole).mockResolvedValue(fail("BAD_REQUEST", "Expiry must be in the future"));
    const onChanged = vi.fn();
    const { user } = setup(<GroupSharesPanel fileId="f1" canManage onChanged={onChanged} />);
    await user.click(await screen.findByRole("button", { name: "Stop sharing with Finance" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only managers can change sharing"));
    // The revoke transition settles after the toast; wait for the picker to re-enable.
    await waitFor(() => expect(comboboxShowing("Choose a group")).toBeEnabled());
    await user.click(comboboxShowing("Choose a group"));
    await user.click(await screen.findByRole("option", { name: "Legal (5)" }));
    await user.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Expiry must be in the future"));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("says when no groups are available to share with", async () => {
    vi.mocked(listGroups).mockResolvedValue(ok([]));
    vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([]));
    setup(<GroupSharesPanel fileId="f1" canManage />);
    expect(await screen.findByText("Not shared with any group.")).toBeInTheDocument();
    expect(comboboxShowing("No groups available")).toBeDisabled();
  });

  it("is read-only for non-managers and does not list all groups", async () => {
    vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([grant({ role: "EDITOR", grantedBy: null })]));
    setup(<GroupSharesPanel fileId="f1" canManage={false} />);
    const item = (await screen.findByText("Finance")).closest("li")!;
    expect(within(item).getByText("Editor")).toBeInTheDocument();
    expect(item).toHaveTextContent("1 member");
    expect(item).not.toHaveTextContent("shared by");
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(listGroups).not.toHaveBeenCalled();
  });

  it("renders nothing for a non-manager when no group has access", async () => {
    vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([]));
    const { container } = setup(<GroupSharesPanel fileId="f1" canManage={false} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("toasts a load failure", async () => {
    vi.mocked(getFileGroupPermissions).mockResolvedValue(fail("NOT_FOUND", "File not found"));
    setup(<GroupSharesPanel fileId="f1" canManage />);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File not found"));
    expect(await screen.findByText("Not shared with any group.")).toBeInTheDocument();
  });
});
