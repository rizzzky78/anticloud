import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { getFileIntegrity } from "@/actions/duplicates";
import { FileIntegrity } from "@/components/file-integrity";
import { deferred, fail, ok, setup, stubClipboard } from "../helpers/components-render";

vi.mock("@/actions/duplicates", () => ({ getFileIntegrity: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

const SHA = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

describe("<FileIntegrity>", () => {
  it("renders nothing while loading", () => {
    vi.mocked(getFileIntegrity).mockReturnValue(deferred<never>().promise);
    const { container } = render(<FileIntegrity fileId="f1" version={1} />);
    expect(container).toBeEmptyDOMElement();
    expect(getFileIntegrity).toHaveBeenCalledWith({ fileId: "f1" });
  });

  it("shows the checksum and copies it", async () => {
    vi.mocked(getFileIntegrity).mockResolvedValue(ok({ sha256: SHA, duplicates: [] }));
    const { user } = setup(<FileIntegrity fileId="f1" version={1} />);
    expect(await screen.findByText(SHA)).toBeInTheDocument();
    expect(screen.queryByText(/Identical files/)).not.toBeInTheDocument();
    const writeText = stubClipboard();
    await user.click(screen.getByTitle("Copy checksum"));
    expect(writeText).toHaveBeenCalledWith(SHA);
  });

  it("stays quiet when the clipboard is unavailable", async () => {
    vi.mocked(getFileIntegrity).mockResolvedValue(ok({ sha256: SHA, duplicates: [] }));
    const { user } = setup(<FileIntegrity fileId="f1" version={1} />);
    await screen.findByText(SHA);
    stubClipboard().mockRejectedValue(new Error("insecure context"));
    await user.click(screen.getByTitle("Copy checksum"));
    expect(screen.getByText(SHA)).toBeInTheDocument();
  });

  it("says when the checksum has not been computed", async () => {
    vi.mocked(getFileIntegrity).mockResolvedValue(ok({ sha256: null, duplicates: [] }));
    render(<FileIntegrity fileId="f1" version={1} />);
    expect(await screen.findByText("Not computed yet for this file.")).toBeInTheDocument();
    expect(screen.queryByTitle("Copy checksum")).not.toBeInTheDocument();
  });

  it("tells a failed request apart from a missing checksum", async () => {
    vi.mocked(getFileIntegrity).mockResolvedValue(fail("FORBIDDEN", "No access"));
    render(<FileIntegrity fileId="f1" version={1} />);
    expect(await screen.findByText(/The checksum could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText("Not computed yet for this file.")).not.toBeInTheDocument();
  });

  it("lists identical files with links, folder and owner", async () => {
    vi.mocked(getFileIntegrity).mockResolvedValue(
      ok({
        sha256: SHA,
        duplicates: [
          { id: "f2", displayName: "copy.txt", folderPath: "/archive", ownerName: "Bo Chen" },
          { id: "f3", displayName: "orphan.txt", folderPath: "/", ownerName: null },
        ],
      }),
    );
    render(<FileIntegrity fileId="f1" version={1} />);
    expect(await screen.findByText("Identical files (2)")).toBeInTheDocument();
    const items = screen.getAllByRole("listitem");
    expect(within(items[0]).getByRole("link", { name: "copy.txt" })).toHaveAttribute("href", "/files/f2");
    expect(items[0]).toHaveTextContent("copy.txt · /archive · Bo Chen");
    expect(within(items[1]).getByRole("link", { name: "orphan.txt" })).toHaveAttribute("href", "/files/f3");
    expect(items[1].textContent).toBe("orphan.txt · /");
  });

  it("refetches for a new version", async () => {
    vi.mocked(getFileIntegrity).mockResolvedValue(ok({ sha256: SHA, duplicates: [] }));
    const { rerender } = render(<FileIntegrity fileId="f1" version={1} />);
    await screen.findByText(SHA);
    vi.mocked(getFileIntegrity).mockResolvedValue(ok({ sha256: "a".repeat(64), duplicates: [] }));
    rerender(<FileIntegrity fileId="f1" version={2} />);
    expect(await screen.findByText("a".repeat(64))).toBeInTheDocument();
    expect(getFileIntegrity).toHaveBeenCalledTimes(2);
  });

  it("shows the antivirus verdict with engine and scan time next to the checksum", async () => {
    vi.mocked(getFileIntegrity).mockResolvedValue(ok({ sha256: SHA, duplicates: [] }));
    render(
      <FileIntegrity
        fileId="f1"
        version={1}
        scan={{ status: "CLEAN", engine: "ClamAV 1.4.1/27490", scannedAt: new Date().toISOString() }}
      />,
    );
    expect(await screen.findByText(/^Clean · ClamAV 1\.4\.1\/27490 · scanned /)).toBeInTheDocument();
  });

  it("shows only the status while a scan is pending and no line for never-scanned content", async () => {
    vi.mocked(getFileIntegrity).mockResolvedValue(ok({ sha256: SHA, duplicates: [] }));
    const { rerender } = render(
      <FileIntegrity fileId="f1" version={1} scan={{ status: "PENDING", engine: null, scannedAt: null }} />,
    );
    expect(await screen.findByText("Scanning…")).toBeInTheDocument();
    rerender(<FileIntegrity fileId="f1" version={1} scan={{ status: null, engine: null, scannedAt: null }} />);
    expect(screen.queryByText("Antivirus")).not.toBeInTheDocument();
  });
});
