import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { deleteFilePermanently, restoreFile } from "@/actions/file-config";
import { TrashClient } from "@/app/(app)/trash/trash-client";
import type { DeletedFileEntry } from "@/lib/file-list";
import { formatDate } from "@/lib/format";
import { deferred, fail, ok, setup } from "../../../../helpers/components-render";
import { routerMock } from "../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../helpers/components-sonner"));
vi.mock("@/actions/file-config", () => ({ restoreFile: vi.fn(), deleteFilePermanently: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const deletedAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

function entry(over: Partial<DeletedFileEntry> & { id: string }): DeletedFileEntry {
  return {
    displayName: `${over.id}.txt`,
    mimeType: "text/plain",
    size: "2048",
    folderPath: "/docs",
    deletedAt: deletedAgo(DAY),
    ...over,
  };
}

const rowFor = (name: string) => screen.getByTitle(name).closest("tr")!;

describe("<TrashClient>", () => {
  it("shows an empty recycle bin", () => {
    setup(<TrashClient initialFiles={[]} />);
    expect(screen.getByText("Recycle bin is empty")).toBeInTheDocument();
    expect(screen.getByText("Deleted files appear here for 30 days.")).toBeInTheDocument();
  });

  it("lists deleted files with folder, size and deletion date", () => {
    const deletedAt = deletedAgo(2 * DAY);
    setup(<TrashClient initialFiles={[entry({ id: "a", displayName: "budget.xlsx", folderPath: "/finance", size: "1048576", deletedAt })]} />);
    const row = rowFor("budget.xlsx");
    expect(row).toHaveTextContent("/finance");
    expect(row).toHaveTextContent("1 MB");
    expect(row).toHaveTextContent(formatDate(deletedAt));
    expect(within(row).getByRole("button", { name: "Restore budget.xlsx" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Delete budget.xlsx permanently" })).toBeInTheDocument();
  });

  it.each([
    ["more than a week left", DAY - HOUR, "29 days left", "secondary"],
    ["one day left", 28 * DAY + HOUR, "1 day left", "destructive"],
    ["under a week left", 25 * DAY - HOUR, "5 days left", "destructive"],
    ["hours left", 30 * DAY - 5 * HOUR + 1000, "4 hours left", "destructive"],
    ["one hour left", 30 * DAY - HOUR - 60_000, "1 hour left", "destructive"],
    ["minutes left", 30 * DAY - 30 * 60_000, "< 1 hour left", "destructive"],
    ["an expired grace period", 31 * DAY, "Expired", "destructive"],
  ])("labels %s", (_label, ago, text, variant) => {
    setup(<TrashClient initialFiles={[entry({ id: "a", deletedAt: deletedAgo(ago) })]} />);
    const badge = within(rowFor("a.txt")).getAllByText(text).find((el) => el.getAttribute("data-slot") === "badge")!;
    expect(badge).toHaveAttribute("data-variant", variant);
  });

  it("filters by name, case-insensitively, with a no-match message", async () => {
    const { user } = setup(
      <TrashClient initialFiles={[entry({ id: "a", displayName: "Budget.xlsx" }), entry({ id: "b", displayName: "notes.md" })]} />,
    );
    await user.type(screen.getByRole("textbox", { name: "Search deleted files" }), "budget");
    expect(screen.getByTitle("Budget.xlsx")).toBeInTheDocument();
    expect(screen.queryByTitle("notes.md")).not.toBeInTheDocument();
    await user.clear(screen.getByRole("textbox", { name: "Search deleted files" }));
    await user.type(screen.getByRole("textbox", { name: "Search deleted files" }), "zzz");
    expect(screen.getByText("No matching deleted files")).toBeInTheDocument();
  });

  it("restores a file, removes it from the list and refreshes", async () => {
    vi.mocked(restoreFile).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<TrashClient initialFiles={[entry({ id: "a" }), entry({ id: "b" })]} />);
    await user.click(screen.getByRole("button", { name: "Restore a.txt" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Restored "a.txt"'));
    expect(restoreFile).toHaveBeenCalledWith({ fileId: "a" });
    expect(screen.queryByTitle("a.txt")).not.toBeInTheDocument();
    expect(screen.getByTitle("b.txt")).toBeInTheDocument();
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("disables every Restore button while one restore runs", async () => {
    const pending = deferred<Awaited<ReturnType<typeof restoreFile>>>();
    vi.mocked(restoreFile).mockReturnValue(pending.promise);
    const { user } = setup(<TrashClient initialFiles={[entry({ id: "a" }), entry({ id: "b" })]} />);
    await user.click(screen.getByRole("button", { name: "Restore a.txt" }));
    expect(screen.getByRole("button", { name: "Restore a.txt" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Restore b.txt" })).toBeDisabled();
    pending.resolve(ok({ success: true }) as never);
    await waitFor(() => expect(screen.getByRole("button", { name: "Restore b.txt" })).toBeEnabled());
  });

  it("keeps the file and toasts when restoring fails (e.g. name conflict)", async () => {
    vi.mocked(restoreFile).mockResolvedValue(fail("CONFLICT", "A file with this name already exists in /docs"));
    const { user } = setup(<TrashClient initialFiles={[entry({ id: "a" })]} />);
    await user.click(screen.getByRole("button", { name: "Restore a.txt" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A file with this name already exists in /docs"));
    expect(screen.getByTitle("a.txt")).toBeInTheDocument();
    expect(routerMock.refresh).not.toHaveBeenCalled();
  });

  it("drops a permanently deleted file from the list", async () => {
    vi.mocked(deleteFilePermanently).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<TrashClient initialFiles={[entry({ id: "a" }), entry({ id: "b" })]} />);
    await user.click(screen.getByRole("button", { name: "Delete a.txt permanently" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: /Delete/ }));
    await waitFor(() => expect(screen.queryByTitle("a.txt")).not.toBeInTheDocument());
    expect(deleteFilePermanently).toHaveBeenCalledWith({ fileId: "a" });
    expect(screen.getByTitle("b.txt")).toBeInTheDocument();
  });
});
