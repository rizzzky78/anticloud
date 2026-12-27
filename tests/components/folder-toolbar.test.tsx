import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { configureFolder, createFolder, deleteFolder, getFolderInfo, moveFolder, renameFolder } from "@/actions/folders";
import { FolderToolbar } from "@/components/folder-toolbar";
import { routerMock } from "../helpers/next-runtime";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/folders", () => ({
  configureFolder: vi.fn(),
  createFolder: vi.fn(),
  deleteFolder: vi.fn(),
  getFolderInfo: vi.fn(async () => ({ ok: true, data: null })),
  moveFolder: vi.fn(),
  renameFolder: vi.fn(),
  listFolderShares: vi.fn(async () => ({ ok: true, data: [] })),
  revokeFolderShare: vi.fn(),
  shareFolder: vi.fn(),
}));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/groups", () => ({ listGroups: vi.fn(async () => ({ ok: true, data: [] })) }));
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

type Props = React.ComponentProps<typeof FolderToolbar>;
function renderBar(p: Partial<Props> = {}) {
  return setup(
    <FolderToolbar
      currentFolderPath="/projects/q3"
      folderPaths={["/projects/q3", "/projects/q3/raw", "/archive/2025", "/docs"]}
      canUpload
      canCreateFolder
      canManage
      ownerName="Alice"
      isOwner
      {...p}
    />,
  );
}
async function menuItem(user: ReturnType<typeof setup>["user"], name: string) {
  await user.click(screen.getByRole("button", { name: "Folder actions" }));
  await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name }));
}

describe("<FolderToolbar>", () => {
  it("at the root only offers New folder", () => {
    renderBar({ currentFolderPath: "/" });
    expect(screen.getByRole("button", { name: /New folder/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Share folder" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Folder actions" })).not.toBeInTheDocument();
  });

  it("viewers of a shared folder see the owner and no actions", () => {
    renderBar({ canUpload: false, canManage: false, isOwner: false });
    expect(screen.getByText("Owned by Alice")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("editors can add folders but not manage", () => {
    renderBar({ canManage: false, isOwner: false });
    expect(screen.getByRole("button", { name: /New folder/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Folder actions" })).not.toBeInTheDocument();
  });

  it("guests who may upload cannot create folders", () => {
    renderBar({ canCreateFolder: false, canManage: false, isOwner: false });
    expect(screen.queryByRole("button", { name: /New folder/ })).not.toBeInTheDocument();
  });

  it("creates a folder and navigates into it", async () => {
    const pending = deferred<never>();
    vi.mocked(createFolder).mockReturnValue(pending.promise);
    const { user } = renderBar();
    await user.click(screen.getByRole("button", { name: /New folder/ }));
    const dialog = await screen.findByRole("dialog", { name: "New folder" });
    expect(dialog).toHaveTextContent("Create a folder inside q3. You will own it.");
    const create = within(dialog).getByRole("button", { name: "Create" });
    expect(create).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Name"), "Drafts{Enter}");
    expect(createFolder).toHaveBeenCalledWith({ parentPath: "/projects/q3", name: "Drafts" });
    pending.resolve(ok({ path: "/projects/q3/Drafts" }) as never);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Folder "Drafts" created'));
    expect(routerMock.push).toHaveBeenCalledWith("/files?folderPath=%2Fprojects%2Fq3%2FDrafts");
    // A refresh right after push would cancel the navigation (the target page is dynamic anyway).
    expect(routerMock.refresh).not.toHaveBeenCalled();
  });

  it("toasts a failed create", async () => {
    vi.mocked(createFolder).mockResolvedValue(fail("CONFLICT", "A folder with that name already exists"));
    const { user } = renderBar({ currentFolderPath: "/" });
    await user.click(screen.getByRole("button", { name: /New folder/ }));
    expect(await screen.findByText(/inside your files/)).toBeInTheDocument();
    await user.type(screen.getByLabelText("Name"), "docs");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A folder with that name already exists"));
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it("renames the folder, prefilled with its name", async () => {
    vi.mocked(renameFolder).mockResolvedValue(ok({ path: "/projects/Q3-final" }) as never);
    const { user } = renderBar();
    await menuItem(user, "Rename");
    const input = await screen.findByLabelText("Name");
    expect(input).toHaveValue("q3");
    await user.clear(input);
    await user.type(input, "Q3-final");
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(renameFolder).toHaveBeenCalledWith({ path: "/projects/q3", name: "Q3-final" });
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files?folderPath=%2Fprojects%2FQ3-final"));
  });

  it("moves the folder, excluding itself, its subtree and its current parent", async () => {
    vi.mocked(moveFolder).mockResolvedValue(ok({ path: "/archive/q3" }) as never);
    const { user } = renderBar();
    await menuItem(user, "Move");
    const dialog = await screen.findByRole("dialog", { name: "Move folder" });
    await user.click(within(dialog).getByRole("combobox"));
    const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(options).toEqual(["/ (root)", "/archive", "/archive/2025", "/docs"]);
    await user.click(screen.getByRole("option", { name: "/archive" }));
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    expect(moveFolder).toHaveBeenCalledWith({ path: "/projects/q3", newParentPath: "/archive" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Folder moved"));
  });

  it("deletes the folder and goes to the parent", async () => {
    vi.mocked(deleteFolder).mockResolvedValue(ok({ filesTrashed: 4 }) as never);
    const { user } = renderBar();
    await menuItem(user, "Delete");
    const dialog = await screen.findByRole("alertdialog", { name: "Delete folder?" });
    await user.click(within(dialog).getByRole("button", { name: "Delete folder" }));
    expect(deleteFolder).toHaveBeenCalledWith({ path: "/projects/q3" });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Folder deleted · 4 file(s) moved to the Recycle Bin"),
    );
    expect(routerMock.push).toHaveBeenCalledWith("/files?folderPath=%2Fprojects");
  });

  it("deleting an empty folder omits the file count; failures toast", async () => {
    vi.mocked(deleteFolder).mockResolvedValueOnce(ok({ filesTrashed: 0 }) as never).mockResolvedValueOnce(fail("FORBIDDEN", "Only managers can delete"));
    const { user } = renderBar();
    await menuItem(user, "Delete");
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete folder" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Folder deleted"));
    await menuItem(user, "Delete");
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete folder" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only managers can delete"));
  });

  it("opens the share dialog", async () => {
    const { user } = renderBar();
    await user.click(screen.getByRole("button", { name: "Share folder" }));
    expect(await screen.findByRole("dialog", { name: "Share folder" })).toHaveTextContent("/projects/q3");
  });

  describe("dedicated and isolated folders", () => {
    const info = (over: Record<string, unknown> = {}) => ({
      ok: true as const,
      data: {
        path: "/projects/q3",
        exists: true,
        ownerId: "u1",
        ownerName: "Alice",
        level: "ADMIN",
        canUpload: true,
        canManage: true,
        canConfigure: true,
        dedication: { kind: "user", id: "u2", name: "Bob", role: "EDITOR" },
        isolated: true,
        insideIsolated: true,
        ...over,
      },
    });

    it("does not load folder info at the root", () => {
      renderBar({ currentFolderPath: "/" });
      expect(getFolderInfo).not.toHaveBeenCalled();
    });

    it("shows the dedication and isolation badges from the folder info", async () => {
      vi.mocked(getFolderInfo).mockResolvedValueOnce(info() as never);
      renderBar();
      expect(await screen.findByText("Dedicated to Bob")).toBeInTheDocument();
      expect(screen.getByText("Isolated")).toBeInTheDocument();
      expect(getFolderInfo).toHaveBeenCalledWith({ path: "/projects/q3" });
    });

    it("marks subfolders of an isolated folder, without a dedication badge", async () => {
      vi.mocked(getFolderInfo).mockResolvedValueOnce(info({ dedication: null, isolated: false }) as never);
      renderBar();
      expect(await screen.findByText("Isolated")).toBeInTheDocument();
      expect(screen.queryByText(/Dedicated to/)).not.toBeInTheDocument();
    });

    it("hides Dedicated settings from managers who cannot configure", async () => {
      vi.mocked(getFolderInfo).mockResolvedValueOnce(info({ canConfigure: false }) as never);
      const { user } = renderBar();
      await screen.findByText("Dedicated to Bob");
      await user.click(screen.getByRole("button", { name: "Folder actions" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
      expect(within(menu).queryByRole("menuitem", { name: "Dedicated settings" })).not.toBeInTheDocument();
    });

    it("saves dedicated settings prefilled from the folder info and reloads it", async () => {
      vi.mocked(getFolderInfo).mockResolvedValue(info() as never);
      vi.mocked(configureFolder).mockResolvedValueOnce(ok({}) as never);
      const { user } = renderBar();
      await screen.findByText("Dedicated to Bob");
      await menuItem(user, "Dedicated settings");
      const dialog = await screen.findByRole("dialog", { name: "Dedicated folder settings" });
      const isolate = within(dialog).getByRole("switch", { name: /Isolate this folder/ });
      expect(isolate).toBeChecked();
      await user.click(isolate);
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(configureFolder).toHaveBeenCalledWith({
          path: "/projects/q3",
          target: { type: "user", id: "u2" },
          role: "EDITOR",
          isolated: false,
        }),
      );
      expect(toast.success).toHaveBeenCalledWith("Dedicated folder settings saved");
      expect(routerMock.refresh).toHaveBeenCalled();
      await waitFor(() => expect(getFolderInfo).toHaveBeenCalledTimes(2));
    });

    it("toasts a failed save and keeps the dialog open", async () => {
      vi.mocked(getFolderInfo).mockResolvedValue(info() as never);
      vi.mocked(configureFolder).mockResolvedValueOnce(fail("FORBIDDEN", "Only the folder owner can change this") as never);
      const { user } = renderBar();
      await screen.findByText("Dedicated to Bob");
      await menuItem(user, "Dedicated settings");
      const dialog = await screen.findByRole("dialog", { name: "Dedicated folder settings" });
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only the folder owner can change this"));
      expect(screen.getByRole("dialog", { name: "Dedicated folder settings" })).toBeInTheDocument();
    });
  });
});
