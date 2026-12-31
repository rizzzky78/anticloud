import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { subDays } from "date-fns";
import { toast } from "sonner";
import { bulkSoftDeleteFiles } from "@/actions/file-config";
import { getJob } from "@/actions/jobs";
import { useSession } from "@/lib/auth-client";
import { FileList } from "@/components/file-list";
import { routerMock } from "../helpers/next-runtime";
import { fail, ok } from "../helpers/components-render";
import { setupWithJobs } from "../helpers/components-providers";
import { fileEntry } from "../helpers/components-fixtures";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({ useSession: vi.fn() }));
vi.mock("@/actions/jobs", () => ({ getJob: vi.fn() }));
vi.mock("@/actions/file-config", () => ({ softDeleteFile: vi.fn(), bulkSoftDeleteFiles: vi.fn() }));
vi.mock("@/actions/files", () => ({ renameFile: vi.fn(), moveFile: vi.fn(), setVisibility: vi.fn() }));
vi.mock("@/actions/stars", () => ({ setStarred: vi.fn() }));
vi.mock("@/actions/roles", () => ({ getFilePermissions: vi.fn(), grantFileRole: vi.fn(), revokeFileRole: vi.fn() }));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/groups", () => ({ getFileGroupPermissions: vi.fn(), grantGroupRole: vi.fn(), listGroups: vi.fn(), revokeGroupRole: vi.fn() }));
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
const mine = fileEntry({ id: "a", displayName: "mine.pdf" });
/** Sections follow the creation date in the viewer's time zone, not the server's key. */
const yesterday = subDays(new Date(), 1).toISOString();
const mine2 = fileEntry({ id: "b", displayName: "mine2.txt", mimeType: "text/plain", createdAt: yesterday });
const theirs = fileEntry({ id: "c", displayName: "theirs.pdf", ownerId: "u-other", canManage: false });
const buckets = [
  { key: "today", label: "Today", files: [mine, theirs] },
  { key: "yesterday", label: "Yesterday", files: [mine2] },
];

const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useSession).mockReturnValue({ data: { user: { id: OWNER } } } as never);
  vi.stubGlobal("fetch", fetchMock);
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

function renderList(props: Partial<React.ComponentProps<typeof FileList>> = {}) {
  return setupWithJobs(
    <FileList buckets={buckets} userId={OWNER} userRole="VIEWER" currentFolderPath="/" folderPaths={["/docs"]} {...props} />,
  );
}
const toolbar = () => screen.getByRole("toolbar", { name: "Selection actions" });

describe("<FileList>", () => {
  it("shows an empty state for the root and for a folder, with an upload button", async () => {
    const { user, unmount } = renderList({ buckets: [] });
    expect(screen.getByText("No files yet")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Upload File/ }));
    expect(await screen.findByRole("dialog", { name: "Upload Files" })).toBeInTheDocument();
    unmount();
    renderList({ buckets: [], currentFolderPath: "/projects/q3" });
    expect(screen.getByText("No files in q3")).toBeInTheDocument();
  });

  it("renders the title, folders and date buckets", () => {
    renderList({ subfolders: ["/docs", "/photos/2026"], currentFolderPath: "/" });
    expect(screen.getByText("My Drive")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "2026" })).toHaveAttribute("href", "/files?folderPath=%2Fphotos%2F2026");
    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.getByText("Yesterday")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "mine.pdf" })).toBeInTheDocument();
  });

  it("uses a custom title, the folder name, or search results", () => {
    const { unmount } = renderList({ title: "Starred" });
    expect(screen.getByText("Starred")).toBeInTheDocument();
    unmount();
    const r = renderList({ currentFolderPath: "/a/reports" });
    expect(screen.getByText("reports")).toBeInTheDocument();
    r.unmount();
    renderList({ files: [mine, mine2] });
    expect(screen.getByText("Search Results (2)")).toBeInTheDocument();
  });

  it("switches between list and grid views", async () => {
    const { user } = renderList();
    expect(screen.getByRole("button", { name: "List view" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByRole("table")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Grid view" }));
    expect(screen.getByRole("button", { name: "Grid view" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "mine.pdf" })).toBeInTheDocument();
  });

  it("merges date sections into one and back, persisting the choice", async () => {
    const { user } = renderList();
    const toggle = screen.getByRole("button", { name: "Group by date" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("heading", { name: "Today" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Yesterday" })).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("heading", { name: "All files" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Today" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("table")).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem("anticloud-view-preferences")!).state).toMatchObject({ groupByDate: false });

    await user.click(toggle);
    expect(screen.getByRole("heading", { name: "Today" })).toBeInTheDocument();
  });

  it("offers no merge toggle when there is only one date section", () => {
    renderList({ buckets: [buckets[0]] });
    expect(screen.queryByRole("button", { name: "Group by date" })).not.toBeInTheDocument();
  });

  it("restores the saved grid view after mount", async () => {
    localStorage.setItem("anticloud-view-preferences", JSON.stringify({ state: { viewMode: "grid", groupByDate: true }, version: 1 }));
    renderList();
    await waitFor(() => expect(screen.getByRole("button", { name: "Grid view" })).toHaveAttribute("aria-pressed", "true"));
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("selects files individually and per section, with a counting toolbar", async () => {
    const { user } = renderList();
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Select mine.pdf" }));
    expect(toolbar()).toHaveTextContent("1 file selected");
    const [todayAll] = screen.getAllByRole("checkbox", { name: "Select all loaded files in this section" });
    await user.click(todayAll);
    expect(toolbar()).toHaveTextContent("2 files selected");
    expect(todayAll).toBeChecked();
    await user.click(todayAll);
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Select mine2.txt" }));
    await user.click(within(toolbar()).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
  });

  it("offers delete only when a selected file is manageable", async () => {
    const { user } = renderList();
    await user.click(screen.getByRole("checkbox", { name: "Select theirs.pdf" }));
    expect(within(toolbar()).queryByRole("button", { name: "Move selected files to Recycle Bin" })).not.toBeInTheDocument();
    expect(within(toolbar()).getByRole("button", { name: "Download selected files" })).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Select mine.pdf" }));
    expect(within(toolbar()).getByRole("button", { name: "Move selected files to Recycle Bin" })).toBeInTheDocument();
  });

  it("bulk deletes only manageable files and reports full success", async () => {
    vi.mocked(bulkSoftDeleteFiles).mockResolvedValue(ok({ deleted: ["a", "b"], failed: [] }) as never);
    vi.mocked(toast.loading).mockReturnValue("t1" as never);
    const { user } = renderList();
    for (const n of ["mine.pdf", "theirs.pdf", "mine2.txt"]) {
      await user.click(screen.getByRole("checkbox", { name: `Select ${n}` }));
    }
    await user.click(screen.getByRole("button", { name: "Move selected files to Recycle Bin" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Move 2 files to Recycle Bin?" });
    await user.click(within(dialog).getByRole("button", { name: "Move to Recycle Bin" }));
    expect(bulkSoftDeleteFiles).toHaveBeenCalledWith({ fileIds: ["a", "b"] });
    expect(toast.loading).toHaveBeenCalledWith("Moving 2 files to recycle bin...");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Moved 2 files to recycle bin", { id: "t1" }));
    expect(routerMock.refresh).toHaveBeenCalled();
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
  });

  it("reports partial and total bulk delete failures", async () => {
    vi.mocked(bulkSoftDeleteFiles)
      .mockResolvedValueOnce(ok({ deleted: ["a"], failed: [{ id: "b", reason: "Read-only" }] }) as never)
      .mockResolvedValueOnce(ok({ deleted: [], failed: [{ id: "a", reason: "File is read-only" }] }) as never)
      .mockResolvedValueOnce(fail("UNAUTHORIZED", "Authentication required"));
    vi.mocked(toast.loading).mockReturnValue("t" as never);
    const { user } = renderList();
    const run = async (names: string[]) => {
      for (const n of names) await user.click(screen.getByRole("checkbox", { name: `Select ${n}` }));
      await user.click(screen.getByRole("button", { name: "Move selected files to Recycle Bin" }));
      await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Move to Recycle Bin" }));
    };
    await run(["mine.pdf", "mine2.txt"]);
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith("Moved 1 to recycle bin, 1 could not be deleted", { id: "t" }));
    await run(["mine.pdf"]);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File is read-only", { id: "t" }));
    await run(["mine.pdf"]);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Authentication required", { id: "t" }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("bulk downloads a small selection as a zip", async () => {
    const createObjectURL = vi.fn(() => "blob:zip");
    const revokeObjectURL = vi.fn();
    Object.assign(window.URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fetchMock.mockResolvedValue(new Response(new Blob(["PK"]), { headers: { "content-type": "application/zip" } }));
    vi.mocked(toast.loading).mockReturnValue("d" as never);
    const { user } = renderList();
    await user.click(screen.getByRole("checkbox", { name: "Select mine.pdf" }));
    await user.click(screen.getByRole("checkbox", { name: "Select theirs.pdf" }));
    await user.click(screen.getByRole("button", { name: "Download selected files" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/files/bulk-download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileIds: ["a", "c"] }),
    });
    expect(toast.loading).toHaveBeenCalledWith("Preparing bulk download for 2 files...");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Download ready", { id: "d" }));
    expect(click).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:zip");
  });

  it("is read-only in the public browser and zips a selection without the bulk endpoint", async () => {
    Object.assign(window.URL, { createObjectURL: vi.fn(() => "blob:zip"), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fetchMock.mockImplementation(async () => new Response("content"));
    vi.mocked(toast.loading).mockReturnValue("p" as never);
    const open = fileEntry({ id: "o", displayName: "open.txt", canManage: false, starred: false });
    const locked = fileEntry({ id: "l", displayName: "locked.txt", canManage: false, locked: true, hasPassword: true });
    const { user } = renderList({
      buckets: [{ key: "today", label: "Today", files: [open, locked] }],
      subfolders: ["/docs"],
      canUpload: false,
      publicView: true,
    });
    expect(screen.getByRole("link", { name: "open.txt" })).toHaveAttribute("href", "/public/o");
    expect(screen.getByRole("link", { name: "docs" })).toHaveAttribute("href", "/public?folderPath=%2Fdocs");
    expect(screen.queryByRole("button", { name: "Star" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Select open.txt" }));
    await user.click(screen.getByRole("checkbox", { name: "Select locked.txt" }));
    await user.click(screen.getByRole("button", { name: "Download selected files" }));
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith("Download ready, 1 left out", expect.objectContaining({ id: "p" })),
    );
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/files/o?download=1"]);
    expect(click).toHaveBeenCalled();
  });

  it("enqueues an async archive job for large selections", async () => {
    fetchMock.mockResolvedValue(Response.json({ async: true, jobId: "job-1" }));
    vi.mocked(getJob).mockResolvedValue(
      ok({ id: "job-1", type: "BULK_ARCHIVE", status: "PENDING", attempts: 0, maxAttempts: 3, error: null, result: null, startedAt: null, completedAt: null, createdAt: new Date().toISOString() }) as never,
    );
    vi.mocked(toast.loading).mockReturnValue("d" as never);
    const { user } = renderList();
    await user.click(screen.getByRole("checkbox", { name: "Select mine.pdf" }));
    await user.click(screen.getByRole("button", { name: "Download selected files" }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Download job enqueued!", { id: "d", description: "Track progress in your task console." }),
    );
    await waitFor(() => expect(getJob).toHaveBeenCalledWith({ jobId: "job-1" }));
    expect(JSON.parse(localStorage.getItem(`anticloud:recent-jobs:${OWNER}`)!)).toEqual(["job-1"]);
  });

  it("reports bulk download errors", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ message: "Too many files" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ unexpected: true }));
    vi.mocked(toast.loading).mockReturnValue("d" as never);
    const { user } = renderList();
    await user.click(screen.getByRole("checkbox", { name: "Select mine.pdf" }));
    await user.click(screen.getByRole("button", { name: "Download selected files" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Too many files", { id: "d" }));
    await user.click(screen.getByRole("button", { name: "Download selected files" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Invalid response from server", { id: "d" }));
    expect(toolbar()).toBeInTheDocument();
  });
});
