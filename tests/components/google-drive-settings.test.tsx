import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import {
  disconnectGoogleDrive,
  getDriveStatus,
  retryFailedDriveSyncs,
  type DriveStatus,
} from "@/actions/google-drive";
import { GoogleDriveSettings } from "@/components/google-drive-settings";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({ authClient: { linkSocial: vi.fn() } }));
vi.mock("@/actions/google-drive", () => ({
  disconnectGoogleDrive: vi.fn(),
  getDriveStatus: vi.fn(),
  retryFailedDriveSyncs: vi.fn(),
}));

function status(over: Partial<DriveStatus> = {}): DriveStatus {
  return { enabled: true, connected: false, scopeMissing: false, linkedFiles: 0, failedFiles: 0, ...over };
}

async function renderWith(s: DriveStatus) {
  vi.mocked(getDriveStatus).mockResolvedValue(ok(s));
  const utils = setup(<GoogleDriveSettings />);
  await screen.findByText("Google Drive");
  return utils;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/settings");
});
afterEach(() => window.history.replaceState(null, "", "/"));

describe("<GoogleDriveSettings>", () => {
  it("renders nothing when Drive is not configured", async () => {
    vi.mocked(getDriveStatus).mockResolvedValue(ok(status({ enabled: false })));
    const { container } = render(<GoogleDriveSettings />);
    await waitFor(() => expect(getDriveStatus).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when the status request fails", async () => {
    vi.mocked(getDriveStatus).mockResolvedValue(fail("UNAUTHORIZED", "Sign in required"));
    const { container } = render(<GoogleDriveSettings />);
    await waitFor(() => expect(getDriveStatus).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("offers Connect when not connected", async () => {
    await renderWith(status());
    expect(screen.getByText("Not connected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect Google Drive" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Disconnect" })).not.toBeInTheDocument();
    expect(screen.queryByText(/linked/)).not.toBeInTheDocument();
  });

  it("starts the Google consent flow with the settings callbacks", async () => {
    const pending = deferred<{ error: null }>();
    vi.mocked(authClient.linkSocial).mockReturnValue(pending.promise as never);
    const { user } = await renderWith(status());
    await user.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect(authClient.linkSocial).toHaveBeenCalledWith({
      provider: "google",
      callbackURL: "/settings?drive=connected",
      errorCallbackURL: "/settings?drive=error",
    });
    // Busy until the browser leaves for Google.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Connect Google Drive" })).not.toBeInTheDocument());
  });

  it("toasts and re-enables when the consent flow cannot start", async () => {
    vi.mocked(authClient.linkSocial).mockResolvedValue({ error: { message: "Provider not configured" } } as never);
    const { user } = await renderWith(status());
    await user.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Provider not configured"));
    expect(screen.getByRole("button", { name: "Connect Google Drive" })).toBeEnabled();
  });

  it("falls back to a generic message when the error has none", async () => {
    vi.mocked(authClient.linkSocial).mockResolvedValue({ error: { message: "" } } as never);
    const { user } = await renderWith(status());
    await user.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not start Google sign-in"));
  });

  it("shows a healthy connection with linked count and only Disconnect", async () => {
    await renderWith(status({ connected: true, linkedFiles: 1 }));
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("1 file linked")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Connect|Reconnect/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry failed" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
  });

  it("warns about a missing Drive scope and offers Reconnect", async () => {
    await renderWith(status({ connected: true, scopeMissing: true, linkedFiles: 0 }));
    expect(screen.getByText("Permission missing")).toBeInTheDocument();
    expect(screen.getByText(/Drive access was not granted/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    expect(screen.getByText("0 files linked")).toBeInTheDocument();
  });

  it("retries failed syncs and reloads the status", async () => {
    vi.mocked(retryFailedDriveSyncs).mockResolvedValue(ok({ queued: 2 }) as never);
    const { user } = await renderWith(status({ connected: true, linkedFiles: 5, failedFiles: 2 }));
    expect(screen.getByText(/5 files linked/)).toHaveTextContent("5 files linked · 2 failed to sync");
    vi.mocked(getDriveStatus).mockResolvedValue(ok(status({ connected: true, linkedFiles: 5, failedFiles: 0 })));
    await user.click(screen.getByRole("button", { name: "Retry failed" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Retrying 2 files"));
    expect(retryFailedDriveSyncs).toHaveBeenCalledWith();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry failed" })).not.toBeInTheDocument());
    expect(getDriveStatus).toHaveBeenCalledTimes(2);
  });

  it("uses the singular for one retried file and toasts retry errors", async () => {
    vi.mocked(retryFailedDriveSyncs).mockResolvedValueOnce(ok({ queued: 1 }) as never);
    const { user } = await renderWith(status({ connected: true, linkedFiles: 1, failedFiles: 1 }));
    await user.click(screen.getByRole("button", { name: "Retry failed" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Retrying 1 file"));

    vi.mocked(retryFailedDriveSyncs).mockResolvedValueOnce(fail("CONFLICT", "Google Drive is not connected"));
    await user.click(await screen.findByRole("button", { name: "Retry failed" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Google Drive is not connected"));
  });

  describe("disconnect", () => {
    it("keeps Drive copies by default", async () => {
      vi.mocked(disconnectGoogleDrive).mockResolvedValue(ok({ unlinked: 3, removed: 0, failed: 0 }));
      const { user } = await renderWith(status({ connected: true, linkedFiles: 3 }));
      vi.mocked(getDriveStatus).mockResolvedValue(ok(status()));
      await user.click(screen.getByRole("button", { name: "Disconnect" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Google Drive?" });
      const box = within(dialog).getByRole("checkbox", { name: "Also delete the 3 linked copies from my Google Drive" });
      expect(box).not.toBeChecked();
      await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Google Drive disconnected. Existing copies stay in your Drive."),
      );
      expect(disconnectGoogleDrive).toHaveBeenCalledWith({ removeCopies: false });
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(await screen.findByRole("button", { name: "Connect Google Drive" })).toBeInTheDocument();
    });

    it("removes copies when asked and reports partial failures", async () => {
      vi.mocked(disconnectGoogleDrive).mockResolvedValue(ok({ unlinked: 3, removed: 2, failed: 1 }));
      const { user } = await renderWith(status({ connected: true, linkedFiles: 3 }));
      await user.click(screen.getByRole("button", { name: "Disconnect" }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("checkbox"));
      await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Google Drive disconnected. 2 copies removed from Drive, 1 could not be removed.",
        ),
      );
      expect(disconnectGoogleDrive).toHaveBeenCalledWith({ removeCopies: true });
    });

    it("uses the singular for one removed copy", async () => {
      vi.mocked(disconnectGoogleDrive).mockResolvedValue(ok({ unlinked: 1, removed: 1, failed: 0 }));
      const { user } = await renderWith(status({ connected: true, linkedFiles: 1 }));
      await user.click(screen.getByRole("button", { name: "Disconnect" }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("checkbox", { name: "Also delete the 1 linked copy from my Google Drive" }));
      await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Google Drive disconnected. 1 copy removed from Drive."),
      );
    });

    it("hides the remove-copies option when nothing is linked", async () => {
      const { user } = await renderWith(status({ connected: true, linkedFiles: 0 }));
      await user.click(screen.getByRole("button", { name: "Disconnect" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    });

    it("keeps the dialog open and toasts a failure", async () => {
      vi.mocked(disconnectGoogleDrive).mockResolvedValue(fail("INTERNAL", "Token revocation failed"));
      const { user } = await renderWith(status({ connected: true, linkedFiles: 2 }));
      await user.click(screen.getByRole("button", { name: "Disconnect" }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Token revocation failed"));
      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Disconnect" })).toBeEnabled();
    });

    it("Cancel closes without calling the server", async () => {
      const { user } = await renderWith(status({ connected: true, linkedFiles: 2 }));
      await user.click(screen.getByRole("button", { name: "Disconnect" }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(disconnectGoogleDrive).not.toHaveBeenCalled();
    });
  });

  describe("consent round-trip result in the URL", () => {
    it("toasts success and strips drive/error params, keeping others", async () => {
      window.history.replaceState(null, "", "/settings?tab=account&drive=connected");
      await renderWith(status({ connected: true }));
      expect(toast.success).toHaveBeenCalledWith("Google Drive connected");
      expect(window.location.pathname + window.location.search).toBe("/settings?tab=account");
    });

    it("toasts an error for any other result and leaves a clean URL", async () => {
      window.history.replaceState(null, "", "/settings?drive=error&error=access_denied");
      await renderWith(status());
      expect(toast.error).toHaveBeenCalledWith("Google Drive was not connected. Please try again.");
      expect(window.location.pathname + window.location.search).toBe("/settings");
    });

    it("does nothing without a drive param", async () => {
      window.history.replaceState(null, "", "/settings?tab=account");
      await renderWith(status());
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(window.location.search).toBe("?tab=account");
    });
  });
});
