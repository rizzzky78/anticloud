import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { softDeleteFile } from "@/actions/file-config";
import { FileRow } from "@/components/file-row";
import type { FileListEntry } from "@/lib/api/types";
import { routerMock } from "../helpers/next-runtime";
import { fail, ok, setup } from "../helpers/components-render";
import { fileEntry } from "../helpers/components-fixtures";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/file-config", () => ({ softDeleteFile: vi.fn() }));
vi.mock("@/actions/files", () => ({ renameFile: vi.fn(), moveFile: vi.fn(), setVisibility: vi.fn() }));
vi.mock("@/actions/stars", () => ({ setStarred: vi.fn() }));
vi.mock("@/actions/roles", () => ({ getFilePermissions: vi.fn(async () => ({ ok: true, data: [] })), grantFileRole: vi.fn(), revokeFileRole: vi.fn() }));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/groups", () => ({
  getFileGroupPermissions: vi.fn(async () => ({ ok: true, data: [] })),
  grantGroupRole: vi.fn(),
  listGroups: vi.fn(async () => ({ ok: true, data: [] })),
  revokeGroupRole: vi.fn(),
}));
vi.mock("@/actions/share-links", () => ({
  createShareLink: vi.fn(),
  getShareLinkActivity: vi.fn(),
  listShareLinks: vi.fn(async () => ({ ok: true, data: [] })),
  regenerateShareLink: vi.fn(),
  resendShareEmail: vi.fn(),
  revokeShareLink: vi.fn(),
  updateShareLink: vi.fn(),
  getShareEmailEnabled: vi.fn(async () => ({ ok: true, data: false })),
  shareByEmail: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

const OWNER = "u-owner";
function renderRow(
  file: FileListEntry = fileEntry(),
  { userId = OWNER, userRole = "VIEWER", viewMode = "list" as "list" | "grid", isSelected = false } = {},
) {
  const onSuccess = vi.fn();
  const onSelectChange = vi.fn();
  const onItemClick = vi.fn();
  const onItemDoubleClick = vi.fn();
  const row = (
    <FileRow
      file={file}
      userId={userId}
      userRole={userRole}
      folderPaths={["/docs"]}
      onSuccess={onSuccess}
      isSelected={isSelected}
      onSelectChange={onSelectChange}
      viewMode={viewMode}
      onItemClick={onItemClick}
      onItemDoubleClick={onItemDoubleClick}
    />
  );
  const utils = setup(viewMode === "list" ? <table><tbody>{row}</tbody></table> : row);
  return { onSuccess, onSelectChange, onItemClick, onItemDoubleClick, ...utils };
}

async function openMenu(user: ReturnType<typeof setup>["user"], name = "report.pdf") {
  await user.click(screen.getByRole("button", { name: `Actions for ${name}` }));
  return screen.findByRole("menu");
}

describe("<FileRow> list view", () => {
  it("renders name link, size, access badges and selection checkbox", () => {
    renderRow(fileEntry({ visibility: "PUBLIC", hasPassword: true, isReadOnly: true, isMentionRestricted: true }));
    expect(screen.getByRole("link", { name: "report.pdf" })).toHaveAttribute("href", "/files/f1");
    expect(screen.getAllByText("2 KB").length).toBeGreaterThan(0);
    expect(screen.getByText("Public", { selector: "span[data-slot='badge'], span" })).toBeInTheDocument();
    expect(screen.getByText("Password protected")).toBeInTheDocument();
    expect(screen.getByText("Read-only")).toBeInTheDocument();
    expect(screen.getByText("Gated")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select report.pdf" })).not.toBeChecked();
  });

  it("shows Private for private files", () => {
    renderRow();
    expect(screen.getByText("Private")).toBeInTheDocument();
  });

  it("selects on click and opens on double-click, but not from checkbox or menu", async () => {
    const { user, onSelectChange, onItemClick, onItemDoubleClick } = renderRow();
    await user.click(screen.getAllByText("2 KB").at(-1)!);
    expect(onItemClick).toHaveBeenCalledTimes(1);
    expect(onItemDoubleClick).not.toHaveBeenCalled();
    await user.dblClick(screen.getByRole("link", { name: "report.pdf" }));
    expect(onItemDoubleClick).toHaveBeenCalledTimes(1);
    expect(routerMock.push).not.toHaveBeenCalled();
    onItemClick.mockClear();
    onItemDoubleClick.mockClear();
    await user.click(screen.getByRole("checkbox", { name: "Select report.pdf" }));
    expect(onSelectChange).toHaveBeenCalledWith(true);
    await openMenu(user);
    expect(onItemClick).not.toHaveBeenCalled();
    expect(onItemDoubleClick).not.toHaveBeenCalled();
  });

  it("shows a star button only when starred state is known", () => {
    const { unmount } = renderRow(fileEntry({ starred: true }));
    expect(screen.getByRole("button", { name: "Unstar" })).toBeInTheDocument();
    unmount();
    renderRow();
    expect(screen.queryByRole("button", { name: /^(Un)?star$/i })).not.toBeInTheDocument();
  });

  it("owners get the full action menu", async () => {
    const { user } = renderRow();
    const menu = await openMenu(user);
    const items = within(menu).getAllByRole("menuitem").map((m) => m.textContent?.trim());
    expect(items).toEqual(["Download", "Configure", "Rename", "Move", "Visibility", "Share", "Replace", "Delete"]);
    expect(within(menu).getByRole("menuitem", { name: "Download" })).toHaveAttribute("href", "/api/files/f1?download=1");
    expect(within(menu).getByRole("menuitem", { name: "Configure" })).toHaveAttribute("href", "/files/f1");
  });

  it("people without manage rights only get download and configure", async () => {
    const { user } = renderRow(fileEntry({ canManage: false }), { userId: "u-stranger" });
    const menu = await openMenu(user);
    expect(within(menu).getAllByRole("menuitem").map((m) => m.textContent?.trim())).toEqual(["Download", "Configure"]);
  });

  it("follows the server's manage right, not the account role", async () => {
    const manager = renderRow(fileEntry(), { userId: "u-manager", userRole: "VIEWER" });
    expect(within(await openMenu(manager.user)).getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    manager.unmount();
    const admin = renderRow(fileEntry({ canManage: false }), { userId: "u-admin", userRole: "ADMIN" });
    expect(within(await openMenu(admin.user)).queryByRole("menuitem", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("read-only files disable mutations for everyone but superadmins", async () => {
    const ro = fileEntry({ isReadOnly: true });
    const a = renderRow(ro, { userId: "u-admin", userRole: "ADMIN" });
    let menu = await openMenu(a.user);
    for (const name of ["Rename", "Move", "Replace", "Delete"]) {
      expect(within(menu).getByRole("menuitem", { name })).toHaveAttribute("data-disabled");
    }
    expect(within(menu).getByRole("menuitem", { name: "Visibility" })).not.toHaveAttribute("data-disabled");
    a.unmount();

    const s = renderRow(ro, { userId: "u-super", userRole: "SUPERADMIN" });
    menu = await openMenu(s.user);
    expect(within(menu).getByRole("menuitem", { name: "Delete" })).not.toHaveAttribute("data-disabled");
    s.unmount();

    const o = renderRow(ro);
    menu = await openMenu(o.user);
    expect(within(menu).getByRole("menuitem", { name: "Rename" })).toHaveAttribute("data-disabled");
  });

  it("opens the rename dialog from the menu", async () => {
    const { user } = renderRow();
    await user.click(within(await openMenu(user)).getByRole("menuitem", { name: "Rename" }));
    expect(await screen.findByRole("dialog", { name: "Rename File" })).toBeInTheDocument();
    expect(screen.getByLabelText("New Name")).toHaveValue("report.pdf");
  });

  it("opens move, visibility, replace and share dialogs", async () => {
    const { user } = renderRow();
    for (const [item, title] of [
      ["Move", "Move File"],
      ["Visibility", "File Access & Visibility"],
      ["Replace", "Upload a new version"],
      ["Share", "Share: report.pdf"],
    ]) {
      await user.click(within(await openMenu(user)).getByRole("menuitem", { name: item }));
      expect(await screen.findByRole("dialog", { name: title })).toBeInTheDocument();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    }
  });

  it("moves the file to the recycle bin after confirmation", async () => {
    vi.mocked(softDeleteFile).mockResolvedValue(ok({ success: true }) as never);
    const { user, onSuccess } = renderRow();
    await user.click(within(await openMenu(user)).getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Move file to Recycle Bin?" });
    expect(dialog).toHaveTextContent('"report.pdf"');
    await user.click(within(dialog).getByRole("button", { name: "Move to Recycle Bin" }));
    expect(softDeleteFile).toHaveBeenCalledWith({ fileId: "f1" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("File moved to recycle bin"));
    expect(onSuccess).toHaveBeenCalled();
  });

  it("toasts a failed delete", async () => {
    vi.mocked(softDeleteFile).mockResolvedValue(fail("READ_ONLY", "File is read-only"));
    const { user, onSuccess } = renderRow();
    await user.click(within(await openMenu(user)).getByRole("menuitem", { name: "Delete" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Move to Recycle Bin" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File is read-only"));
    expect(onSuccess).not.toHaveBeenCalled();
  });
});

describe("<FileRow> grid view", () => {
  it("renders a card with a stretched link, size and a selectable checkbox", async () => {
    const { user, onSelectChange } = renderRow(fileEntry({ mimeType: "image/png", displayName: "pic.png" }), { viewMode: "grid", isSelected: true });
    expect(screen.getByRole("link", { name: "pic.png" })).toHaveAttribute("href", "/files/f1");
    expect(screen.getByRole("img", { name: "pic.png" })).toHaveAttribute("src", "/api/files/f1?preview=1");
    const box = screen.getByRole("checkbox", { name: "Select pic.png" });
    expect(box).toBeChecked();
    await user.click(box);
    expect(onSelectChange).toHaveBeenCalledWith(false);
    const menu = await openMenu(user, "pic.png");
    expect(within(menu).getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
  });
});
