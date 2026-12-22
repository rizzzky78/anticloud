import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import {
  getFileDriveState,
  linkFileToDrive,
  retryDriveSync,
  setDriveSharing,
  unlinkFileFromDrive,
  type FileDriveState,
} from "@/actions/google-drive";
import { FileDrivePanel } from "@/components/file-drive-panel";
import { fail, ok, setup, stubClipboard } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/google-drive", () => ({
  getFileDriveState: vi.fn(),
  linkFileToDrive: vi.fn(),
  retryDriveSync: vi.fn(),
  setDriveSharing: vi.fn(),
  unlinkFileFromDrive: vi.fn(),
}));

type Link = NonNullable<FileDriveState["link"]>;
const DRIVE_URL = "https://drive.google.com/file/d/abc123/view";

function state(over: Partial<FileDriveState> = {}): FileDriveState {
  return { enabled: true, canLink: true, connected: true, hasPassword: false, link: null, ...over };
}
function link(over: Partial<Link> = {}): Link {
  return {
    mine: true,
    status: "SYNCED",
    sharing: "PRIVATE",
    webViewLink: DRIVE_URL,
    lastError: null,
    syncedAt: "2026-12-03T10:00:00.000Z",
    ...over,
  };
}

async function renderWith(s: FileDriveState) {
  vi.mocked(getFileDriveState).mockResolvedValue(ok(s));
  const utils = setup(<FileDrivePanel fileId="file-1" version={1} name="report.pdf" />);
  await screen.findByText("Google Drive");
  return utils;
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe("<FileDrivePanel>", () => {
  describe("renders nothing", () => {
    it.each([
      ["Drive is disabled", state({ enabled: false })],
      ["a viewer looks at an unlinked file", state({ canLink: false })],
      ["someone else's copy is private", state({ canLink: false, link: link({ mine: false, webViewLink: null }) })],
    ])("when %s", async (_label, s) => {
      vi.mocked(getFileDriveState).mockResolvedValue(ok(s));
      const { container } = render(<FileDrivePanel fileId="file-1" version={1} name="a" />);
      await waitFor(() => expect(getFileDriveState).toHaveBeenCalledWith({ fileId: "file-1" }));
      expect(container).toBeEmptyDOMElement();
    });

    it("when the state request fails", async () => {
      vi.mocked(getFileDriveState).mockResolvedValue(fail("NOT_FOUND", "File not found"));
      const { container } = render(<FileDrivePanel fileId="file-1" version={1} name="a" />);
      await waitFor(() => expect(getFileDriveState).toHaveBeenCalled());
      expect(container).toBeEmptyDOMElement();
    });
  });

  it("refetches when the version or name changes", async () => {
    vi.mocked(getFileDriveState).mockResolvedValue(ok(state()));
    const { rerender } = render(<FileDrivePanel fileId="file-1" version={1} name="a.pdf" />);
    await waitFor(() => expect(getFileDriveState).toHaveBeenCalledTimes(1));
    rerender(<FileDrivePanel fileId="file-1" version={2} name="a.pdf" />);
    await waitFor(() => expect(getFileDriveState).toHaveBeenCalledTimes(2));
    rerender(<FileDrivePanel fileId="file-1" version={2} name="b.pdf" />);
    await waitFor(() => expect(getFileDriveState).toHaveBeenCalledTimes(3));
  });

  describe("owner, not linked", () => {
    it("points to Settings when Drive is not connected", async () => {
      await renderWith(state({ connected: false }));
      expect(screen.getByRole("link", { name: "Connect Google Drive" })).toHaveAttribute("href", "/settings");
      expect(screen.queryByRole("button", { name: "Link to Google Drive" })).not.toBeInTheDocument();
    });

    it("links privately by default", async () => {
      vi.mocked(linkFileToDrive).mockResolvedValue(ok({ queued: true }) as never);
      const { user } = await renderWith(state());
      expect(screen.getByRole("switch", { name: "Anyone with the link can view" })).not.toBeChecked();
      vi.mocked(getFileDriveState).mockResolvedValue(ok(state({ link: link({ status: "PENDING", webViewLink: null }) })));
      await user.click(screen.getByRole("button", { name: "Link to Google Drive" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Uploading to Google Drive…"));
      expect(linkFileToDrive).toHaveBeenCalledWith({ fileId: "file-1", sharing: "PRIVATE" });
      expect(await screen.findByText("Syncing")).toBeInTheDocument();
    });

    it("links publicly when the switch is on", async () => {
      vi.mocked(linkFileToDrive).mockResolvedValue(ok({ queued: true }) as never);
      const { user } = await renderWith(state());
      await user.click(screen.getByRole("switch", { name: "Anyone with the link can view" }));
      await user.click(screen.getByRole("button", { name: "Link to Google Drive" }));
      await waitFor(() => expect(linkFileToDrive).toHaveBeenCalledWith({ fileId: "file-1", sharing: "PUBLIC" }));
    });

    it("forces private sharing for password-protected files", async () => {
      vi.mocked(linkFileToDrive).mockResolvedValue(ok({ queued: true }) as never);
      const { user } = await renderWith(state({ hasPassword: true }));
      expect(screen.getByRole("switch", { name: "Anyone with the link can view" })).toBeDisabled();
      expect(screen.getByText("Password-protected files can only be shared privately on Drive.")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Link to Google Drive" }));
      await waitFor(() => expect(linkFileToDrive).toHaveBeenCalledWith({ fileId: "file-1", sharing: "PRIVATE" }));
    });

    it("toasts a link failure", async () => {
      vi.mocked(linkFileToDrive).mockResolvedValue(fail("CONFLICT", "Google Drive is not connected"));
      const { user } = await renderWith(state());
      await user.click(screen.getByRole("button", { name: "Link to Google Drive" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Google Drive is not connected"));
      await waitFor(() => expect(screen.getByRole("button", { name: "Link to Google Drive" })).toBeEnabled());
    });
  });

  describe("owner, linked", () => {
    it("shows Synced, Open in Drive, last-synced time and Unlink", async () => {
      await renderWith(state({ link: link() }));
      expect(screen.getByText("Synced")).toBeInTheDocument();
      const open = screen.getByRole("link", { name: "Open in Drive" });
      expect(open).toHaveAttribute("href", DRIVE_URL);
      expect(open).toHaveAttribute("target", "_blank");
      expect(open).toHaveAttribute("rel", "noopener noreferrer");
      expect(screen.getByText(`Last synced ${new Date("2026-12-03T10:00:00.000Z").toLocaleString()}`)).toBeInTheDocument();
      expect(screen.queryByTitle("Copy Drive link")).not.toBeInTheDocument(); // private
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Unlink" })).toBeInTheDocument();
    });

    it("copies a public Drive link", async () => {
      const { user } = await renderWith(state({ link: link({ sharing: "PUBLIC" }) }));
      const writeText = stubClipboard();
      await user.click(screen.getByTitle("Copy Drive link"));
      expect(writeText).toHaveBeenCalledWith(DRIVE_URL);
    });

    it("toasts when the clipboard refuses", async () => {
      const { user } = await renderWith(state({ link: link({ sharing: "PUBLIC" }) }));
      stubClipboard().mockRejectedValue(new Error("denied"));
      await user.click(screen.getByTitle("Copy Drive link"));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not copy the link"));
    });

    it("toggles sharing on and off", async () => {
      vi.mocked(setDriveSharing).mockResolvedValue(ok(undefined) as never);
      const { user } = await renderWith(state({ link: link() }));
      vi.mocked(getFileDriveState).mockResolvedValue(ok(state({ link: link({ sharing: "PUBLIC" }) })));
      await user.click(screen.getByRole("switch", { name: "Anyone with the link can view" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Drive copy is now shared by link"));
      expect(setDriveSharing).toHaveBeenCalledWith({ fileId: "file-1", sharing: "PUBLIC" });
      await waitFor(() => expect(screen.getByRole("switch", { name: "Anyone with the link can view" })).toBeChecked());

      vi.mocked(getFileDriveState).mockResolvedValue(ok(state({ link: link() })));
      await user.click(screen.getByRole("switch", { name: "Anyone with the link can view" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Drive copy is now private"));
      expect(setDriveSharing).toHaveBeenLastCalledWith({ fileId: "file-1", sharing: "PRIVATE" });
    });

    it("lets a password-protected public copy be made private but not the reverse", async () => {
      await renderWith(state({ hasPassword: true, link: link({ sharing: "PUBLIC" }) }));
      expect(screen.getByRole("switch", { name: "Anyone with the link can view" })).toBeEnabled();
    });

    it("blocks making a password-protected copy public", async () => {
      await renderWith(state({ hasPassword: true, link: link() }));
      expect(screen.getByRole("switch", { name: "Anyone with the link can view" })).toBeDisabled();
    });

    it("toasts a sharing failure", async () => {
      vi.mocked(setDriveSharing).mockResolvedValue(fail("FORBIDDEN", "Password-protected files cannot be public"));
      const { user } = await renderWith(state({ link: link() }));
      await user.click(screen.getByRole("switch", { name: "Anyone with the link can view" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Password-protected files cannot be public"));
    });

    it("shows the sync error and retries", async () => {
      vi.mocked(retryDriveSync).mockResolvedValue(ok(undefined) as never);
      const { user } = await renderWith(state({ link: link({ status: "ERROR", lastError: "Quota exceeded", syncedAt: null }) }));
      expect(screen.getByText("Sync failed")).toBeInTheDocument();
      expect(screen.getByText("Quota exceeded")).toBeInTheDocument();
      expect(screen.queryByText(/Last synced/)).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Retrying sync"));
      expect(retryDriveSync).toHaveBeenCalledWith({ fileId: "file-1" });
    });

    it("polls every 3 s while the sync is pending and stops once synced", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.mocked(getFileDriveState).mockResolvedValue(ok(state({ link: link({ status: "PENDING", webViewLink: null }) })));
      render(<FileDrivePanel fileId="file-1" version={1} name="a" />);
      await screen.findByText("Syncing");
      expect(getFileDriveState).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(getFileDriveState).toHaveBeenCalledTimes(2);

      vi.mocked(getFileDriveState).mockResolvedValue(ok(state({ link: link() })));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      await screen.findByText("Synced");
      const calls = vi.mocked(getFileDriveState).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(getFileDriveState).toHaveBeenCalledTimes(calls);
    });

    describe("unlink", () => {
      it("deletes the Drive copy by default", async () => {
        vi.mocked(unlinkFileFromDrive).mockResolvedValue(ok(undefined) as never);
        const { user } = await renderWith(state({ link: link() }));
        vi.mocked(getFileDriveState).mockResolvedValue(ok(state()));
        await user.click(screen.getByRole("button", { name: "Unlink" }));
        const dialog = await screen.findByRole("alertdialog", { name: "Unlink from Google Drive?" });
        expect(within(dialog).getByRole("checkbox", { name: "Also delete the copy from my Google Drive" })).toBeChecked();
        await user.click(within(dialog).getByRole("button", { name: "Unlink" }));
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Unlinked from Google Drive"));
        expect(unlinkFileFromDrive).toHaveBeenCalledWith({ fileId: "file-1", removeCopy: true });
        await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
        expect(await screen.findByRole("button", { name: "Link to Google Drive" })).toBeInTheDocument();
      });

      it("keeps the Drive copy when unticked", async () => {
        vi.mocked(unlinkFileFromDrive).mockResolvedValue(ok(undefined) as never);
        const { user } = await renderWith(state({ link: link() }));
        await user.click(screen.getByRole("button", { name: "Unlink" }));
        const dialog = await screen.findByRole("alertdialog");
        await user.click(within(dialog).getByRole("checkbox"));
        await user.click(within(dialog).getByRole("button", { name: "Unlink" }));
        await waitFor(() => expect(unlinkFileFromDrive).toHaveBeenCalledWith({ fileId: "file-1", removeCopy: false }));
      });

      it("never asks to remove a copy that has no Drive URL yet", async () => {
        vi.mocked(unlinkFileFromDrive).mockResolvedValue(ok(undefined) as never);
        const { user } = await renderWith(state({ link: link({ status: "ERROR", webViewLink: null }) }));
        await user.click(screen.getByRole("button", { name: "Unlink" }));
        const dialog = await screen.findByRole("alertdialog");
        expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
        await user.click(within(dialog).getByRole("button", { name: "Unlink" }));
        await waitFor(() => expect(unlinkFileFromDrive).toHaveBeenCalledWith({ fileId: "file-1", removeCopy: false }));
      });

      it("toasts a failure (and, as implemented, still closes the dialog)", async () => {
        vi.mocked(unlinkFileFromDrive).mockResolvedValue(fail("INTERNAL", "Drive API unavailable"));
        const { user } = await renderWith(state({ link: link() }));
        await user.click(screen.getByRole("button", { name: "Unlink" }));
        const dialog = await screen.findByRole("alertdialog");
        await user.click(within(dialog).getByRole("button", { name: "Unlink" }));
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Drive API unavailable"));
        // run() swallows the error, so the trailing .then(() => setUnlinkOpen(false)) still runs.
        await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
        expect(screen.getByRole("button", { name: "Unlink" })).toBeInTheDocument();
      });
    });
  });

  describe("viewer of someone else's public copy", () => {
    it("only offers Open in Drive and Copy, without status or controls", async () => {
      await renderWith(state({ canLink: false, link: link({ mine: false, sharing: "PUBLIC" }) }));
      expect(screen.getByRole("link", { name: "Open in Drive" })).toHaveAttribute("href", DRIVE_URL);
      expect(screen.getByTitle("Copy Drive link")).toBeInTheDocument();
      expect(screen.queryByText("Synced")).not.toBeInTheDocument();
      expect(screen.queryByRole("switch")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Unlink" })).not.toBeInTheDocument();
    });
  });
});
