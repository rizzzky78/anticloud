import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { useSession } from "@/lib/auth-client";
import { getJob } from "@/actions/jobs";
import { recoverFile, softDeleteFile } from "@/actions/file-config";
import { compress, promoteDerivative } from "@/actions/compress";
import { getFileIntegrity } from "@/actions/duplicates";
import { getFileDriveState } from "@/actions/google-drive";
import { getCurrentNote, getNoteHistory } from "@/actions/notes";
import { getFileVersions } from "@/actions/versions";
import { getFilePermissions } from "@/actions/roles";
import { getFileGroupPermissions, listGroups } from "@/actions/groups";
import { getShareEmailEnabled, listShareLinks } from "@/actions/share-links";
import { FileDetailClient, type DerivedFile } from "@/components/file-detail-client";
import type { FileMetaRecord } from "@/lib/api/types";
import { deferred, fail, ok } from "../helpers/components-render";
import { fileMeta } from "../helpers/components-fixtures";
import { setupWithJobs } from "../helpers/components-providers";
import { routerMock } from "../helpers/next-runtime";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({ useSession: vi.fn() }));
vi.mock("@/actions/jobs", () => ({ getJob: vi.fn() }));
vi.mock("@/actions/file-config", () => ({
  softDeleteFile: vi.fn(),
  recoverFile: vi.fn(),
  setTTL: vi.fn(),
  setReadOnly: vi.fn(),
  setMentionRestricted: vi.fn(),
  generatePermanentToken: vi.fn(),
  revokePermanentToken: vi.fn(),
  setFilePassword: vi.fn(),
}));
vi.mock("@/actions/compress", () => ({ compress: vi.fn(), promoteDerivative: vi.fn() }));
vi.mock("@/actions/duplicates", () => ({ getFileIntegrity: vi.fn() }));
vi.mock("@/actions/google-drive", () => ({
  getFileDriveState: vi.fn(),
  linkFileToDrive: vi.fn(),
  retryDriveSync: vi.fn(),
  setDriveSharing: vi.fn(),
  unlinkFileFromDrive: vi.fn(),
}));
vi.mock("@/actions/stars", () => ({ setStarred: vi.fn() }));
vi.mock("@/actions/tags", () => ({ addTag: vi.fn(), removeTag: vi.fn() }));
vi.mock("@/actions/mentions", () => ({ addMention: vi.fn(), removeMention: vi.fn() }));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/notes", () => ({ getCurrentNote: vi.fn(), saveNote: vi.fn(), getNoteHistory: vi.fn() }));
vi.mock("@/actions/versions", () => ({ deleteVersion: vi.fn(), getFileVersions: vi.fn(), restoreVersion: vi.fn() }));
vi.mock("@/actions/files", () => ({ renameFile: vi.fn(), moveFile: vi.fn(), setVisibility: vi.fn() }));
vi.mock("@/actions/roles", () => ({ getFilePermissions: vi.fn(), grantFileRole: vi.fn(), revokeFileRole: vi.fn() }));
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
type Role = "SUPERADMIN" | "ADMIN" | "VIEWER" | "GUEST";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(useSession).mockReturnValue({ data: { user: { id: OWNER } } } as never);
  vi.mocked(getFileIntegrity).mockResolvedValue(ok({ sha256: null, duplicates: [] }));
  vi.mocked(getFileDriveState).mockResolvedValue(
    ok({ enabled: false, canLink: false, connected: false, hasPassword: false, link: null }),
  );
  vi.mocked(getCurrentNote).mockResolvedValue(ok(null) as never);
  vi.mocked(getNoteHistory).mockResolvedValue(ok([]) as never);
  vi.mocked(getFileVersions).mockResolvedValue(ok([]) as never);
  vi.mocked(getFilePermissions).mockResolvedValue(ok([]) as never);
  vi.mocked(getFileGroupPermissions).mockResolvedValue(ok([]));
  vi.mocked(listGroups).mockResolvedValue(ok([]) as never);
  vi.mocked(listShareLinks).mockResolvedValue(ok([]) as never);
  vi.mocked(getShareEmailEnabled).mockResolvedValue(ok(false));
});

interface Opts {
  file?: Partial<FileMetaRecord>;
  role?: Role;
  userId?: string;
  level?: string;
  derivatives?: DerivedFile[];
  parent?: DerivedFile | null;
}

function renderDetail({ file = {}, role = "VIEWER", userId = OWNER, level = "ADMIN", derivatives, parent }: Opts = {}) {
  const meta = fileMeta({ id: "file-123", displayName: "report.pdf", folderPath: "/projects/q3", size: "4096", ...file });
  return setupWithJobs(
    <FileDetailClient
      file={meta}
      ownerName="Ana Owner"
      user={{ id: userId, role, email: "me@example.com", name: "Me" }}
      folderPaths={["/", "/projects", "/projects/q3"]}
      initialTags={["finance"]}
      initialMentions={[]}
      permissionLevel={level}
      initialDerivatives={derivatives}
      initialParentFile={parent}
    />,
  );
}

const derived = (over: Partial<DerivedFile> = {}): DerivedFile => ({
  id: "d1",
  displayName: "report.pdf.gz",
  size: "1024",
  mimeType: "application/gzip",
  createdAt: new Date().toISOString(),
  ...over,
});

describe("<FileDetailClient>", () => {
  describe("header", () => {
    it("shows the name, id, breadcrumb back-link and download link", () => {
      renderDetail();
      expect(screen.getByRole("heading", { level: 1, name: "report.pdf" })).toBeInTheDocument();
      expect(screen.getByText("file-123")).toBeInTheDocument();
      const nav = screen.getByRole("navigation", { name: "Location" });
      expect(within(nav).getByRole("link", { name: /Back/ })).toHaveAttribute("href", "/files?folderPath=%2Fprojects%2Fq3");
      expect(nav).toHaveTextContent("/projects/q3");
      const download = screen.getByRole("link", { name: "Download" });
      expect(download).toHaveAttribute("href", "/api/files/file-123?download=1");
      expect(download).toHaveAttribute("download", "report.pdf");
    });

    it("shows status badges", () => {
      renderDetail({
        file: {
          visibility: "PUBLIC",
          hasPassword: true,
          isReadOnly: true,
          isMentionRestricted: true,
          expiresAt: new Date(Date.now() + 86_400_000 * 3).toISOString(),
        },
      });
      for (const text of ["Public", "Password", "Read-only", "Gated"]) {
        expect(screen.getByText(text)).toBeInTheDocument();
      }
      expect(screen.getByText(/^Expires: /)).toBeInTheDocument();
    });

    it("marks private and expired files", () => {
      renderDetail({ file: { expiresAt: new Date(Date.now() - 1000).toISOString() } });
      expect(screen.getByText("Private")).toBeInTheDocument();
      expect(screen.getByText("Expired")).toBeInTheDocument();
    });

    it("shows owner metadata", () => {
      renderDetail();
      expect(screen.getByText("Ana Owner")).toBeInTheDocument();
      expect(screen.getByText("4 KB")).toBeInTheDocument();
      expect(screen.getByTitle("application/pdf")).toBeInTheDocument();
      expect(screen.getByTitle("/projects/q3")).toBeInTheDocument();
    });
  });

  describe("permissions", () => {
    it("managers get Configure and the actions menu, not 'New version'", async () => {
      const { user } = renderDetail({ level: "ADMIN" });
      expect(screen.getByRole("button", { name: "Configure file" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "New version" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "More file actions" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent?.trim())).toEqual([
        "Rename",
        "Move",
        "Visibility",
        "Upload new version",
        "Delete File",
      ]);
    });

    it("editors only get 'New version'", async () => {
      const { user } = renderDetail({ level: "EDITOR", userId: "u-editor" });
      expect(screen.queryByRole("button", { name: "Configure file" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "More file actions" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "New version" }));
      expect(await screen.findByRole("dialog")).toHaveTextContent("report.pdf");
    });

    it("viewers can only download (and star)", () => {
      renderDetail({ level: "VIEWER", userId: "u-viewer" });
      expect(screen.getByRole("link", { name: "Download" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Configure file" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "More file actions" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "New version" })).not.toBeInTheDocument();
    });

    it("a read-only lock leaves a non-admin owner the settings that can lift it", async () => {
      const { user } = renderDetail({ level: "ADMIN", role: "VIEWER", file: { isReadOnly: true } });
      expect(screen.getByRole("button", { name: "Configure file" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Compress File" })).toBeDisabled();
      await user.click(screen.getByRole("button", { name: "More file actions" }));
      const menu = await screen.findByRole("menu");
      for (const name of ["Rename", "Move", "Upload new version", "Delete File"]) {
        expect(within(menu).getByRole("menuitem", { name })).toHaveAttribute("data-disabled");
      }
    });

    it("a read-only lock keeps an ADMIN user managing but disables mutating items", async () => {
      const { user } = renderDetail({ level: "ADMIN", role: "ADMIN", userId: "u-admin", file: { isReadOnly: true } });
      await user.click(screen.getByRole("button", { name: "More file actions" }));
      const menu = await screen.findByRole("menu");
      for (const name of ["Rename", "Move", "Upload new version", "Delete File"]) {
        expect(within(menu).getByRole("menuitem", { name })).toHaveAttribute("data-disabled");
      }
      expect(within(menu).getByRole("menuitem", { name: "Visibility" })).not.toHaveAttribute("data-disabled");
    });

    it("a SUPERADMIN is not blocked by the read-only lock", async () => {
      const { user } = renderDetail({ level: "SUPERADMIN", role: "SUPERADMIN", userId: "u-root", file: { isReadOnly: true } });
      expect(screen.getByRole("button", { name: "Compress File" })).toBeEnabled();
      await user.click(screen.getByRole("button", { name: "More file actions" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByRole("menuitem", { name: "Delete File" })).not.toHaveAttribute("data-disabled");
    });
  });

  describe("menu dialogs", () => {
    it.each([
      ["Rename", "Rename File"],
      ["Visibility", /visibility/i],
    ])("%s opens its dialog", async (item, title) => {
      const { user } = renderDetail();
      await user.click(screen.getByRole("button", { name: "More file actions" }));
      await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: item }));
      expect(await screen.findByRole("dialog", { name: title })).toBeInTheDocument();
    });

    it("Configure opens the file settings panel", async () => {
      const { user } = renderDetail();
      await user.click(screen.getByRole("button", { name: "Configure file" }));
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
    });
  });

  describe("delete", () => {
    async function openDelete() {
      const utils = renderDetail();
      await utils.user.click(screen.getByRole("button", { name: "More file actions" }));
      await utils.user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Delete File" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Move file to Recycle Bin?" });
      return { ...utils, dialog };
    }

    it("soft-deletes and returns to the file list", async () => {
      vi.mocked(softDeleteFile).mockResolvedValue(ok({ success: true }) as never);
      const { user, dialog } = await openDelete();
      expect(dialog).toHaveTextContent('Are you sure you want to move "report.pdf" to the Recycle Bin?');
      await user.click(within(dialog).getByRole("button", { name: "Move to Recycle Bin" }));
      await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files"));
      expect(softDeleteFile).toHaveBeenCalledWith({ fileId: "file-123" });
      expect(toast.success).toHaveBeenCalledWith("File moved to recycle bin");
    });

    it("shows Deleting… while pending", async () => {
      const pending = deferred<Awaited<ReturnType<typeof softDeleteFile>>>();
      vi.mocked(softDeleteFile).mockReturnValue(pending.promise);
      const { user, dialog } = await openDelete();
      await user.click(within(dialog).getByRole("button", { name: "Move to Recycle Bin" }));
      expect(await within(dialog).findByRole("button", { name: "Deleting..." })).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
      pending.resolve(ok({ success: true }) as never);
      await waitFor(() => expect(routerMock.push).toHaveBeenCalled());
    });

    it("toasts a failure and stays", async () => {
      vi.mocked(softDeleteFile).mockResolvedValue(fail("READ_ONLY", "File is read-only"));
      const { user, dialog } = await openDelete();
      await user.click(within(dialog).getByRole("button", { name: "Move to Recycle Bin" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File is read-only"));
      expect(routerMock.push).not.toHaveBeenCalled();
      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    });
  });

  describe("soft-deleted file", () => {
    const deletedAt = "2026-11-20T12:00:00.000Z";

    it("shows the recycle-bin banner, hides actions and preview, and lets SUPERADMIN recover", async () => {
      vi.mocked(recoverFile).mockResolvedValue(ok({ success: true }) as never);
      const { user } = renderDetail({ role: "SUPERADMIN", level: "SUPERADMIN", userId: "u-root", file: { deletedAt } });
      const banner = screen.getByRole("status");
      expect(banner).toHaveTextContent("This file is in the Recycle Bin");
      expect(banner).toHaveTextContent(`Deleted on ${new Date(deletedAt).toLocaleDateString()}`);
      expect(screen.getByText("Preview Unavailable")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "More file actions" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Configure file" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /star/i })).not.toBeInTheDocument();
      expect(getFileIntegrity).not.toHaveBeenCalled();
      expect(getFileDriveState).not.toHaveBeenCalled();

      await user.click(within(banner).getByRole("button", { name: "Recover File" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("File recovered successfully"));
      expect(recoverFile).toHaveBeenCalledWith({ fileId: "file-123" });
      expect(routerMock.refresh).toHaveBeenCalled();
    });

    it("toasts a failed recovery", async () => {
      vi.mocked(recoverFile).mockResolvedValue(fail("CONFLICT", "A file with this name already exists"));
      const { user } = renderDetail({ role: "SUPERADMIN", level: "SUPERADMIN", userId: "u-root", file: { deletedAt } });
      await user.click(screen.getByRole("button", { name: "Recover File" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A file with this name already exists"));
    });

    it("does not offer recovery below SUPERADMIN", () => {
      renderDetail({ role: "ADMIN", level: "ADMIN", userId: "u-admin", file: { deletedAt } });
      expect(screen.getByRole("status")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Recover File" })).not.toBeInTheDocument();
    });
  });

  describe("preview", () => {
    it("embeds PDFs without the toolbar", () => {
      renderDetail();
      expect(screen.getByTitle("report.pdf preview")).toHaveAttribute("src", "/api/files/file-123?v=1#toolbar=0");
    });

    it("offers Expand and Open in new tab for previewable files", async () => {
      const { user } = renderDetail();
      expect(screen.getByRole("link", { name: "Open preview in new tab" })).toHaveAttribute("href", "/view/file-123");
      await user.click(screen.getByRole("button", { name: "Expand preview" }));
      const dialog = await screen.findByRole("dialog", { name: "report.pdf" });
      expect(within(dialog).getByTitle("report.pdf preview")).toHaveAttribute("src", "/api/files/file-123?v=1#toolbar=0");
    });

    it("explains when a text file is too large to preview, without preview actions", () => {
      renderDetail({ file: { mimeType: "text/plain", displayName: "huge.log", size: String(6 * 1024 * 1024) } });
      expect(screen.getByText("File too large to preview")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Expand preview" })).not.toBeInTheDocument();
    });

    it("uses the image viewer for images", () => {
      renderDetail({ file: { mimeType: "image/png", displayName: "cat.png" } });
      expect(screen.getByRole("img", { name: "cat.png" })).toHaveAttribute("src", "/api/files/file-123?v=1");
    });

    it("fetches text content for JSON files", async () => {
      const fetchMock = vi.fn(async () => new Response('{"a":1}'));
      vi.stubGlobal("fetch", fetchMock);
      renderDetail({ file: { mimeType: "application/json", displayName: "a.json" } });
      expect(await screen.findByText('{"a":1}')).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledWith("/api/files/file-123");
      vi.unstubAllGlobals();
    });

    it("explains when there is no preview", () => {
      renderDetail({ file: { mimeType: "application/x-msdownload", displayName: "setup.exe" } });
      expect(screen.getByText("No preview available")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Expand preview" })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Open preview in new tab" })).not.toBeInTheDocument();
    });
  });

  describe("compression and derivatives", () => {
    it("queues a compression job, tracks it and toasts", async () => {
      vi.mocked(compress).mockResolvedValue(ok({ jobId: "job-77" }) as never);
      vi.mocked(getJob).mockResolvedValue(fail("NOT_FOUND", "Job not found"));
      vi.mocked(toast.loading).mockReturnValue("toast-1");
      const { user } = renderDetail();
      await user.click(screen.getByRole("button", { name: "Compress File" }));
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Compression job enqueued!", {
          id: "toast-1",
          description: "You can track the job progress in your tasks console.",
        }),
      );
      expect(toast.loading).toHaveBeenCalledWith("Queueing compression job...");
      expect(compress).toHaveBeenCalledWith({ fileId: "file-123" });
      await waitFor(() => expect(getJob).toHaveBeenCalledWith({ jobId: "job-77" }));
    });

    it("shows Queueing… while the request is in flight", async () => {
      const pending = deferred<Awaited<ReturnType<typeof compress>>>();
      vi.mocked(compress).mockReturnValue(pending.promise);
      const { user } = renderDetail();
      await user.click(screen.getByRole("button", { name: "Compress File" }));
      expect(await screen.findByRole("button", { name: "Queueing..." })).toBeDisabled();
      pending.resolve(fail("CONFLICT", "Already compressing"));
      await waitFor(() => expect(screen.getByRole("button", { name: "Compress File" })).toBeEnabled());
    });

    it("replaces the loading toast with the error on failure", async () => {
      vi.mocked(compress).mockResolvedValue(fail("BAD_REQUEST", "File is too large to compress"));
      vi.mocked(toast.loading).mockReturnValue("toast-2");
      const { user } = renderDetail();
      await user.click(screen.getByRole("button", { name: "Compress File" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File is too large to compress", { id: "toast-2" }));
    });

    it("hides compression for gzip files", () => {
      renderDetail({ file: { mimeType: "application/gzip", displayName: "a.gz" } });
      expect(screen.queryByRole("button", { name: "Compress File" })).not.toBeInTheDocument();
      expect(screen.getByText("This file type is already compressed, so a gzip copy would not be smaller.")).toBeInTheDocument();
    });

    it("lists derivatives with savings and promotes one", async () => {
      vi.mocked(promoteDerivative).mockResolvedValue(ok({ success: true }) as never);
      vi.mocked(toast.loading).mockReturnValue("toast-3");
      const { user } = renderDetail({ derivatives: [derived()] });
      expect(screen.getByRole("link", { name: "report.pdf.gz" })).toHaveAttribute("href", "/files/d1");
      expect(screen.getByText(/1 KB • application\/gzip •/)).toHaveTextContent("75% smaller");
      await user.click(screen.getByRole("button", { name: "Make Canonical" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("File promoted to canonical!", { id: "toast-3" }));
      expect(promoteDerivative).toHaveBeenCalledWith({ derivativeId: "d1" });
      expect(routerMock.refresh).toHaveBeenCalled();
    });

    it("disables other actions while promoting and toasts failures", async () => {
      const pending = deferred<Awaited<ReturnType<typeof promoteDerivative>>>();
      vi.mocked(promoteDerivative).mockReturnValue(pending.promise);
      vi.mocked(toast.loading).mockReturnValue("toast-4");
      const { user } = renderDetail({ derivatives: [derived(), derived({ id: "d2", displayName: "b.gz" })] });
      const [first] = screen.getAllByRole("button", { name: "Make Canonical" });
      await user.click(first);
      expect(await screen.findByRole("button", { name: "Promoting..." })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Make Canonical" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Compress File" })).toBeDisabled();
      pending.resolve(fail("FORBIDDEN", "Not allowed"));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Not allowed", { id: "toast-4" }));
      expect(screen.getAllByRole("button", { name: "Make Canonical" })).toHaveLength(2);
    });

    it("hides Make Canonical from non-managers", () => {
      renderDetail({ level: "VIEWER", userId: "u-viewer", derivatives: [derived()] });
      expect(screen.queryByRole("button", { name: "Make Canonical" })).not.toBeInTheDocument();
    });

    it("links a derived version back to its source and hides compression", () => {
      renderDetail({
        file: { mimeType: "application/gzip" },
        parent: derived({ id: "orig-1", displayName: "original.pdf", size: "8192", mimeType: "application/pdf" }),
      });
      expect(screen.getByText("Derived Version")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "original.pdf" })).toHaveAttribute("href", "/files/orig-1");
      expect(screen.getByText("8 KB • application/pdf")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Compress File" })).not.toBeInTheDocument();
      expect(screen.queryByText("This file type is already compressed, so a gzip copy would not be smaller.")).not.toBeInTheDocument();
    });

    it("loads integrity and Drive state for the current version", async () => {
      renderDetail({ file: { version: 3 } });
      await waitFor(() => expect(getFileIntegrity).toHaveBeenCalledWith({ fileId: "file-123" }));
      expect(getFileDriveState).toHaveBeenCalledWith({ fileId: "file-123" });
    });
  });

  describe("tabs", () => {
    it("Notes: owner sees Note History; others do not", async () => {
      const { user, unmount } = renderDetail();
      await user.click(screen.getByRole("tab", { name: "Notes" }));
      await waitFor(() => expect(getCurrentNote).toHaveBeenCalled());
      await user.click(screen.getByRole("button", { name: "Note History" }));
      await waitFor(() => expect(getNoteHistory).toHaveBeenCalledWith({ fileId: "file-123", limit: 50 }));
      unmount();

      const other = renderDetail({ level: "EDITOR", userId: "u-editor" });
      await other.user.click(screen.getByRole("tab", { name: "Notes" }));
      expect(screen.queryByRole("button", { name: "Note History" })).not.toBeInTheDocument();
    });

    it("Versions: loads the history", async () => {
      const { user } = renderDetail();
      await user.click(screen.getByRole("tab", { name: "Versions" }));
      await waitFor(() => expect(getFileVersions).toHaveBeenCalled());
      expect(screen.getByText("Version History")).toBeInTheDocument();
    });

    it("Sharing: loads permissions for managers", async () => {
      const { user } = renderDetail();
      await user.click(screen.getByRole("tab", { name: "Sharing" }));
      expect(await screen.findByText("File Access & Sharing")).toBeInTheDocument();
      await waitFor(() => expect(getFilePermissions).toHaveBeenCalled());
    });
  });

  it("shows the tags given by the page", () => {
    renderDetail();
    expect(screen.getByText("#finance")).toBeInTheDocument();
  });
});
