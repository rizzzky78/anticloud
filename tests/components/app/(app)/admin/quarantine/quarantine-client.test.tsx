import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { rescanFailed, rescanFile } from "@/actions/scan";
import { QuarantineClient, type QuarantinedFile } from "@/app/(app)/admin/quarantine/quarantine-client";
import { ok, setup } from "../../../../../helpers/components-render";
import { routerMock } from "../../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../../helpers/components-sonner"));
vi.mock("@/actions/scan", () => ({
  deleteQuarantinedFile: vi.fn(),
  releaseFile: vi.fn(),
  rescanFailed: vi.fn(),
  rescanFile: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

function file(id: string, over: Partial<QuarantinedFile> = {}): QuarantinedFile {
  return {
    id,
    fileId: id,
    version: null,
    displayName: `${id}.bin`,
    mimeType: "application/octet-stream",
    size: "68",
    scanStatus: "FAILED",
    scanSignature: null,
    scannedAt: "2026-12-01T00:00:00.000Z",
    scanEngine: null,
    inRecycleBin: false,
    owner: null,
    uploader: null,
    ...over,
  };
}
type Props = Partial<React.ComponentProps<typeof QuarantineClient>>;
const view = (props: Props = {}) => (
  <QuarantineClient initialFiles={[file("a")]} failedCount={7} scannerEnabled {...props} />
);

describe("<QuarantineClient>", () => {
  it("counts every failed scan, not only the loaded ones, and appends pages of the same search", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({ files: [file("b")], nextCursor: null, failedCount: 7, scannerEnabled: true }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { user } = setup(view({ initialCursor: "c1", query: "bin" }));
    expect(screen.getByRole("button", { name: /Rescan failed/ })).toHaveTextContent("7");
    await user.click(screen.getByRole("button", { name: "Load more files" }));
    expect(await screen.findByTitle("b.bin")).toBeInTheDocument();
    expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/admin/quarantine?q=bin&cursor=c1");
  });

  it("hides a rescanned file at once, and shows it again when the new scan flags it", async () => {
    vi.mocked(rescanFile).mockResolvedValue(ok({ fileId: "a", scanStatus: "PENDING" }) as never);
    const { user, rerender } = setup(view());
    await user.click(screen.getByRole("button", { name: "Rescan a.bin" }));
    await waitFor(() => expect(screen.queryByTitle("a.bin")).not.toBeInTheDocument());
    expect(routerMock.refresh).toHaveBeenCalled();
    rerender(view({ initialFiles: [file("a", { scanStatus: "INFECTED", scannedAt: "2026-12-02T00:00:00.000Z" })] }));
    expect(screen.getByTitle("a.bin")).toBeInTheDocument();
  });

  it("rescans every failed file and keeps the infected ones listed", async () => {
    vi.mocked(rescanFailed).mockResolvedValue(ok({ files: 7, versions: 0 }) as never);
    const { user } = setup(view({ initialFiles: [file("a"), file("bad", { scanStatus: "INFECTED" })] }));
    await user.click(screen.getByRole("button", { name: /Rescan failed/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Rescan queued for 7 files"));
    expect(screen.queryByTitle("a.bin")).not.toBeInTheDocument();
    expect(screen.getByTitle("bad.bin")).toBeInTheDocument();
  });
});
