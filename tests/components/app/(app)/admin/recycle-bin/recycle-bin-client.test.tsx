import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { deleteFilePermanently, recoverFile } from "@/actions/file-config";
import { RecycleBinClient } from "@/app/(app)/admin/recycle-bin/recycle-bin-client";
import { deferred, fail, ok, setup } from "../../../../../helpers/components-render";
import { routerMock } from "../../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../../helpers/components-sonner"));
vi.mock("@/actions/file-config", () => ({ recoverFile: vi.fn(), deleteFilePermanently: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

const DAY = 24 * 60 * 60 * 1000;
type Item = React.ComponentProps<typeof RecycleBinClient>["initialFiles"][number];
function item(over: Partial<Item> & { id: string }): Item {
  return {
    displayName: `${over.id}.pdf`,
    mimeType: "application/pdf",
    size: "4096",
    deletedAt: new Date(Date.now() - 3 * DAY).toISOString(),
    owner: { name: "Ana Lima", email: "ana@example.com" },
    ...over,
  };
}
const rowFor = (name: string) => screen.getByTitle(name).closest("tr")!;

describe("<RecycleBinClient> (admin)", () => {
  it("shows an empty bin", () => {
    setup(<RecycleBinClient initialFiles={[]} />);
    expect(screen.getByText("Recycle bin is empty")).toBeInTheDocument();
    expect(screen.getByText("No soft-deleted files were found.")).toBeInTheDocument();
  });

  it("shows owner details, or marks system-owned files", () => {
    setup(<RecycleBinClient initialFiles={[item({ id: "a" }), item({ id: "b", owner: null })]} />);
    const a = rowFor("a.pdf");
    expect(a).toHaveTextContent("ana@example.com");
    expect(a).toHaveTextContent("application/pdf");
    expect(a).toHaveTextContent("4 KB");
    expect(within(a).getAllByText("26 days left").length).toBeGreaterThan(0);
    const b = rowFor("b.pdf");
    expect(b).toHaveTextContent("System / Unowned");
    expect(b).toHaveTextContent("Unowned");
  });

  describe("paging", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("appends the next page after the server-rendered one", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ files: [item({ id: "b" })], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const { user } = setup(<RecycleBinClient initialFiles={[item({ id: "a" })]} initialCursor="c1" />);
      await user.click(screen.getByRole("button", { name: "Load more files" }));
      expect(await screen.findByTitle("b.pdf")).toBeInTheDocument();
      expect(screen.getByTitle("a.pdf")).toBeInTheDocument();
      expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/admin/recycle-bin?cursor=c1");
    });
  });

  it("filters by file name", async () => {
    const { user } = setup(<RecycleBinClient initialFiles={[item({ id: "alpha" }), item({ id: "beta" })]} />);
    await user.type(screen.getByRole("textbox", { name: "Search deleted files" }), "ALP");
    expect(screen.getByTitle("alpha.pdf")).toBeInTheDocument();
    expect(screen.queryByTitle("beta.pdf")).not.toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: "Search deleted files" }), "x");
    // No search-specific empty message here (unlike the user trash page).
    expect(screen.getByText("Recycle bin is empty")).toBeInTheDocument();
  });

  it("recovers a file for its owner", async () => {
    vi.mocked(recoverFile).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<RecycleBinClient initialFiles={[item({ id: "a" }), item({ id: "b" })]} />);
    await user.click(screen.getByRole("button", { name: "Restore a.pdf" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Successfully restored "a.pdf"'));
    expect(recoverFile).toHaveBeenCalledWith({ fileId: "a" });
    expect(screen.queryByTitle("a.pdf")).not.toBeInTheDocument();
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("disables restore buttons while recovering", async () => {
    const pending = deferred<Awaited<ReturnType<typeof recoverFile>>>();
    vi.mocked(recoverFile).mockReturnValue(pending.promise);
    const { user } = setup(<RecycleBinClient initialFiles={[item({ id: "a" }), item({ id: "b" })]} />);
    await user.click(screen.getByRole("button", { name: "Restore a.pdf" }));
    expect(screen.getByRole("button", { name: "Restore b.pdf" })).toBeDisabled();
    pending.resolve(ok({ success: true }) as never);
    await waitFor(() => expect(screen.getByRole("button", { name: "Restore b.pdf" })).toBeEnabled());
  });

  it("toasts a failed recovery and keeps the row", async () => {
    vi.mocked(recoverFile).mockResolvedValue(fail("FORBIDDEN", "Only superadmins can recover files"));
    const { user } = setup(<RecycleBinClient initialFiles={[item({ id: "a" })]} />);
    await user.click(screen.getByRole("button", { name: "Restore a.pdf" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only superadmins can recover files"));
    expect(screen.getByTitle("a.pdf")).toBeInTheDocument();
  });

  it("removes a permanently deleted file", async () => {
    vi.mocked(deleteFilePermanently).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<RecycleBinClient initialFiles={[item({ id: "a" })]} />);
    await user.click(screen.getByRole("button", { name: "Delete a.pdf permanently" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /Delete/ }));
    await waitFor(() => expect(screen.queryByTitle("a.pdf")).not.toBeInTheDocument());
    expect(screen.getByText("Recycle bin is empty")).toBeInTheDocument();
  });
});
