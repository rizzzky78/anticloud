import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { getFilePermissions } from "@/actions/roles";
import { searchUsers } from "@/actions/users";
import { getFileGroupPermissions, listGroups } from "@/actions/groups";
import { getShareEmailEnabled, listShareLinks } from "@/actions/share-links";
import { FileShareDialog, FileShareTabs } from "@/components/file-share-dialog";
import { ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/roles", () => ({ getFilePermissions: vi.fn(), grantFileRole: vi.fn(), revokeFileRole: vi.fn() }));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/groups", () => ({
  getFileGroupPermissions: vi.fn(),
  grantGroupRole: vi.fn(),
  listGroups: vi.fn(),
  revokeGroupRole: vi.fn(),
}));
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getFilePermissions).mockResolvedValue(ok([]) as never);
  vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([]));
  vi.mocked(listGroups).mockResolvedValue(ok([]));
  vi.mocked(searchUsers).mockResolvedValue(ok([]) as never);
  vi.mocked(listShareLinks).mockResolvedValue(ok([]));
  vi.mocked(getShareEmailEnabled).mockResolvedValue(ok(true));
});

type TabsProps = React.ComponentProps<typeof FileShareTabs>;
const tabs = (p: Partial<TabsProps> = {}) => (
  <FileShareTabs fileId="f1" file={file()} currentUserRole="VIEWER" currentUserId={OWNER} {...p} />
);

describe("<FileShareTabs> / <FileShareDialog>", () => {
  it("the dialog is titled with the file name", async () => {
    setup(<FileShareDialog isOpen onOpenChange={vi.fn()} fileId="f1" file={file()} currentUserRole="VIEWER" currentUserId={OWNER} />);
    expect(screen.getByRole("dialog", { name: "Share: report.pdf" })).toBeInTheDocument();
    await screen.findByText(/No explicit user access/);
  });

  it("managers get People, Links and Email tabs", async () => {
    const { user } = setup(tabs());
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["People", "Links", "Email"]);
    await user.click(screen.getByRole("tab", { name: "Links" }));
    await waitFor(() => expect(listShareLinks).toHaveBeenCalledWith({ fileId: "f1" }));
    await user.click(screen.getByRole("tab", { name: "Email" }));
    expect(await screen.findByText("Send by email")).toBeInTheDocument();
  });

  it("non-managers only see the people panel, without tabs", async () => {
    setup(tabs({ currentUserId: "u-stranger" }));
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(await screen.findByText(/No explicit user access/)).toBeInTheDocument();
    expect(listShareLinks).not.toHaveBeenCalled();
  });

  it("mention-restricted files cannot be shared by link or email, even by admins", async () => {
    setup(tabs({ currentUserRole: "SUPERADMIN", file: file({ isMentionRestricted: true }) }));
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    await screen.findByText(/No explicit user access/);
  });

  it("server-resolved manage right enables links for a file-level manager", async () => {
    setup(tabs({ currentUserId: "u-manager", canManageSharing: true }));
    expect(screen.getByRole("tab", { name: "Links" })).toBeInTheDocument();
    await screen.findByText(/No explicit user access/);
  });

  it("inviting an unknown email from People opens the Email tab with it prefilled", async () => {
    const { user } = setup(tabs());
    await screen.findByText(/No explicit user access/);
    await user.click(screen.getByRole("button", { name: /Search by name, email, or username/ }));
    await user.type(await screen.findByPlaceholderText("Type name or email..."), "guest@else.org");
    await user.click(await screen.findByRole("button", { name: "Send guest@else.org a link by email" }));
    expect(screen.getByRole("tab", { name: "Email" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("button", { name: "Remove guest@else.org" })).toBeInTheDocument();
  });
});
