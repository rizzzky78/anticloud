import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import {
  generatePermanentToken,
  revokePermanentToken,
  setFilePassword,
  setMentionRestricted,
  setReadOnly,
  setTTL,
} from "@/actions/file-config";
import { FileConfigPanel } from "@/components/file-config-panel";
import { fail, ok, setup, stubClipboard } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/file-config", () => ({
  generatePermanentToken: vi.fn(),
  revokePermanentToken: vi.fn(),
  setFilePassword: vi.fn(),
  setMentionRestricted: vi.fn(),
  setReadOnly: vi.fn(),
  setTTL: vi.fn(),
}));

const file = (over: Record<string, unknown> = {}) => ({
  id: "f1",
  displayName: "report.pdf",
  isReadOnly: false,
  isMentionRestricted: false,
  permanentUrlToken: null as string | null,
  expiresAt: null as string | null,
  hasPassword: false,
  ...over,
});

beforeEach(() => vi.clearAllMocks());

function renderPanel(f = file(), userRole = "VIEWER") {
  const onSuccess = vi.fn();
  return { onSuccess, ...setup(<FileConfigPanel file={f as never} userRole={userRole} isOpen onOpenChange={vi.fn()} onSuccess={onSuccess} />) };
}

describe("<FileConfigPanel>", () => {
  it("shows defaults for an unconfigured file", () => {
    renderPanel();
    expect(screen.getByRole("dialog", { name: "Lifecycle Configuration" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /No expiration/ })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Read-Only Mode" })).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Mention-Restricted Gating" })).not.toBeChecked();
    expect(screen.getByText("Off")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create Permanent Link" })).toBeInTheDocument();
  });

  it("toggles read-only and reverts on failure", async () => {
    vi.mocked(setReadOnly).mockResolvedValueOnce(ok({}) as never).mockResolvedValueOnce(fail("FORBIDDEN", "Only managers"));
    const { user, onSuccess } = renderPanel();
    const sw = screen.getByRole("switch", { name: "Read-Only Mode" });
    await user.click(sw);
    expect(setReadOnly).toHaveBeenCalledWith({ fileId: "f1", isReadOnly: true });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("File set to read-only"));
    expect(onSuccess).toHaveBeenCalled();
    await user.click(sw);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only managers"));
    expect(sw).not.toBeChecked();
  });

  it("toggles mention gating", async () => {
    vi.mocked(setMentionRestricted).mockResolvedValue(ok({}) as never);
    const { user } = renderPanel();
    await user.click(screen.getByRole("switch", { name: "Mention-Restricted Gating" }));
    expect(setMentionRestricted).toHaveBeenCalledWith({ fileId: "f1", isMentionRestricted: true });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("File access gated by mentions"));
  });

  it("validates, sets and removes the access password", async () => {
    vi.mocked(setFilePassword).mockResolvedValue(ok({}) as never);
    const { user } = renderPanel();
    const input = screen.getByLabelText(/Access\s+Password/);
    await user.type(input, "abc");
    expect(screen.getByText("Password must be 4-128 characters.")).toBeInTheDocument();
    await user.type(input, "d{Enter}");
    expect(setFilePassword).toHaveBeenCalledWith({ fileId: "f1", password: "abcd" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Access password saved"));
    expect(screen.getByText("On")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove Password" }));
    expect(setFilePassword).toHaveBeenLastCalledWith({ fileId: "f1", password: null });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Access password removed"));
  });

  it("toasts a failed password update", async () => {
    vi.mocked(setFilePassword).mockResolvedValue(fail("BAD_REQUEST", "Password too weak"));
    const { user } = renderPanel(file({ hasPassword: true }));
    await user.type(screen.getByLabelText(/Access\s+Password/), "abcdef");
    await user.click(screen.getByRole("button", { name: "Change" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Password too weak"));
  });

  it("generates, copies, rotates and revokes a permanent link", async () => {
    vi.mocked(generatePermanentToken).mockResolvedValue(ok({ token: "t1", url: "http://localhost:3105/api/files/p/t1" }) as never);
    vi.mocked(revokePermanentToken).mockResolvedValue(ok({}) as never);
    const { user } = renderPanel();
    const writeText = stubClipboard();
    await user.click(screen.getByRole("button", { name: "Create Permanent Link" }));
    expect(generatePermanentToken).toHaveBeenCalledWith({ fileId: "f1" });
    expect(await screen.findByText("http://localhost:3105/api/files/p/t1")).toBeInTheDocument();
    await user.click(screen.getByTitle("Copy URL"));
    expect(writeText).toHaveBeenCalledWith("http://localhost:3105/api/files/p/t1");
    await user.click(screen.getByRole("button", { name: /Rotate Link/ }));
    expect(generatePermanentToken).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole("button", { name: "Revoke Access" }));
    expect(revokePermanentToken).toHaveBeenCalledWith({ fileId: "f1" });
    expect(await screen.findByRole("button", { name: "Create Permanent Link" })).toBeInTheDocument();
  });

  it("toasts a failed link generation", async () => {
    vi.mocked(generatePermanentToken).mockResolvedValue(fail("BAD_REQUEST", "File must be public"));
    const { user } = renderPanel();
    await user.click(screen.getByRole("button", { name: "Create Permanent Link" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File must be public"));
  });

  it("shows an existing expiry countdown and clears it", async () => {
    vi.mocked(setTTL).mockResolvedValue(ok({}) as never);
    const { user } = renderPanel(file({ expiresAt: new Date(Date.now() + 3 * 86_400_000 + 60_000).toISOString() }));
    expect(screen.getByText("expires in 3d")).toBeInTheDocument();
    await user.click(screen.getByTitle("Clear Expiration"));
    expect(setTTL).toHaveBeenCalledWith({ fileId: "f1", expiresAt: null });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Expiration cleared"));
  });

  it("reverts the expiry when saving fails", async () => {
    vi.mocked(setTTL).mockResolvedValue(fail("FORBIDDEN", "Not allowed"));
    const { user } = renderPanel(file({ expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString() }));
    expect(screen.getByText(/expires in [12]h/)).toBeInTheDocument();
    await user.click(screen.getByTitle("Clear Expiration"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Not allowed"));
    expect(screen.getByTitle("Clear Expiration")).toBeInTheDocument();
  });

  it("shows the read-only notice to non-superadmins only", () => {
    const { unmount } = renderPanel(file({ isReadOnly: true }), "ADMIN");
    expect(screen.getByText(/File is Read-only:/)).toBeInTheDocument();
    unmount();
    renderPanel(file({ isReadOnly: true }), "SUPERADMIN");
    expect(screen.queryByText(/File is Read-only:/)).not.toBeInTheDocument();
  });
});
