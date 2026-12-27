import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import {
  createShareLink,
  getShareLinkActivity,
  listShareLinks,
  regenerateShareLink,
  resendShareEmail,
  revokeShareLink,
  updateShareLink,
  type ShareLinkItem,
} from "@/actions/share-links";
import { ShareLinksPanel } from "@/components/share-links-panel";
import { deferred, fail, ok, setup, stubClipboard } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/share-links", () => ({
  createShareLink: vi.fn(),
  getShareLinkActivity: vi.fn(),
  listShareLinks: vi.fn(),
  regenerateShareLink: vi.fn(),
  resendShareEmail: vi.fn(),
  revokeShareLink: vi.fn(),
  updateShareLink: vi.fn(),
}));

const now = Date.now();
function link(over: Partial<ShareLinkItem> = {}): ShareLinkItem {
  return {
    id: "l1",
    kind: "FILE",
    url: "http://localhost:3105/s/abc",
    label: "Vendor review",
    folderPath: null,
    expiresAt: new Date(now + 86_400_000 * 3).toISOString(),
    hasPassword: false,
    allowDownload: true,
    maxDownloads: null,
    downloadCount: 0,
    maxViews: null,
    viewCount: 2,
    recipientEmail: null,
    requireOtp: false,
    maxUploadBytes: null,
    allowedExtensions: [],
    maxUploads: null,
    uploadCount: 0,
    revokedAt: null,
    lastAccessAt: null,
    createdAt: new Date(now - 3600_000).toISOString(),
    createdBy: "Alice",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  delete (navigator as { share?: unknown }).share;
});

function row(title: string) {
  return screen.getByText(title).closest("li") as HTMLElement;
}

async function openMenu(user: ReturnType<typeof setup>["user"], title: string) {
  await user.click(within(row(title)).getByRole("button", { name: "More link actions" }));
  return screen.findByRole("menu");
}

describe("<ShareLinksPanel>", () => {
  it("loads file links and shows status, badges and counters", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(
      ok([
        link(),
        link({ id: "l2", label: null, hasPassword: true, allowDownload: false, maxViews: 5, viewCount: 1 }),
        link({ id: "l3", label: "Old", revokedAt: new Date().toISOString() }),
        link({ id: "l4", label: "Gone", expiresAt: new Date(now - 1000).toISOString() }),
        link({ id: "l5", label: "Capped", maxViews: 2, viewCount: 2 }),
        link({ id: "l6", label: null, recipientEmail: "bob@example.com", requireOtp: true }),
      ]),
    );
    setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    expect(screen.getByText("Loading links…")).toBeInTheDocument();
    expect(listShareLinks).toHaveBeenCalledWith({ fileId: "f1" });
    expect(screen.getByText("Anyone with the link can view this file without an account.")).toBeInTheDocument();

    const active = await screen.findByText("Vendor review");
    expect(within(row("Vendor review")).getByText("Active")).toBeInTheDocument();
    expect(within(row("Vendor review")).getByText("http://localhost:3105/s/abc")).toBeInTheDocument();
    expect(within(row("Vendor review")).getByText(/2 opens · 0 downloads/)).toBeInTheDocument();
    expect(within(row("Vendor review")).getByText(/by Alice/)).toBeInTheDocument();
    expect(active).toBeInTheDocument();

    const unlabeled = within(row("Share link"));
    expect(unlabeled.getByText("Password")).toBeInTheDocument();
    expect(unlabeled.getByText("View only")).toBeInTheDocument();
    expect(unlabeled.getByText(/1 \/ 5 opens/)).toBeInTheDocument();

    expect(within(row("Old")).getByText("Revoked")).toBeInTheDocument();
    expect(within(row("Old")).queryByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
    expect(within(row("Gone")).getByText("Expired")).toBeInTheDocument();
    expect(within(row("Capped")).getByText("Used up")).toBeInTheDocument();
    const emailed = within(row("bob@example.com"));
    expect(emailed.getByText("Email")).toBeInTheDocument();
    expect(emailed.getByText("Code")).toBeInTheDocument();
  });

  it("loads folder and request links with their own copy", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(
      ok([link({ kind: "REQUEST", label: null, maxUploads: 3, uploadCount: 1, maxUploadBytes: String(10 * 1048576), allowedExtensions: ["pdf", "jpg"] })]),
    );
    setup(<ShareLinksPanel target={{ kind: "REQUEST", folderPath: "/inbox" }} />);
    expect(listShareLinks).toHaveBeenCalledWith({ folderPath: "/inbox", kind: "REQUEST" });
    expect(screen.getByText("Request files")).toBeInTheDocument();
    expect(await screen.findByText("File request")).toBeInTheDocument();
    expect(screen.getByText(/1 \/ 3 uploads · ≤ 10 MB each · pdf, jpg/)).toBeInTheDocument();
  });

  it("toasts and shows an empty list when loading fails", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(fail("FORBIDDEN", "You cannot manage links for this file"));
    setup(<ShareLinksPanel target={{ kind: "FOLDER", folderPath: "/a" }} />);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You cannot manage links for this file"));
    expect(screen.queryByText("Loading links…")).not.toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("creates a link from the form, prepends it, copies it and resets the form", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([link()]));
    const created = link({ id: "new", label: "Board", url: "http://localhost:3105/s/new" });
    const pending = deferred<never>();
    vi.mocked(createShareLink).mockReturnValue(pending.promise);
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    const writeText = stubClipboard();

    await user.click(screen.getByRole("button", { name: /New link/ }));
    await user.type(screen.getByLabelText("Label (optional)"), "Board");
    await user.type(screen.getByLabelText("Password (optional)"), "hunter2");
    await user.type(screen.getByLabelText("Download limit"), "3");
    await user.click(screen.getByRole("button", { name: /Create & copy link/ }));

    expect(createShareLink).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "FILE",
        fileId: "f1",
        label: "Board",
        password: "hunter2",
        maxViews: null,
        maxDownloads: 3,
        allowDownload: true,
        expiresAt: expect.any(String),
      }),
    );
    expect(screen.getByRole("button", { name: /Create & copy link/ })).toBeDisabled();
    pending.resolve(ok(created) as never);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Link created and copied"));
    expect(writeText).toHaveBeenCalledWith("http://localhost:3105/s/new");
    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Board");
    expect(screen.queryByLabelText("Label (optional)")).not.toBeInTheDocument();
  });

  it("creates request links into a folder", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([]));
    vi.mocked(createShareLink).mockResolvedValue(ok(link({ kind: "REQUEST", id: "r" })));
    const { user } = setup(<ShareLinksPanel target={{ kind: "REQUEST", folderPath: "/inbox" }} />);
    await waitFor(() => expect(screen.queryByText("Loading links…")).not.toBeInTheDocument());
    stubClipboard();
    await user.click(screen.getByRole("button", { name: /New link/ }));
    await user.type(screen.getByLabelText("Allowed file types (optional)"), "pdf");
    await user.click(screen.getByRole("button", { name: /Create & copy link/ }));
    expect(createShareLink).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "REQUEST", folderPath: "/inbox", allowedExtensions: ["pdf"], maxUploads: null }),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Upload link created and copied"));
  });

  it("validates the form client-side before calling the server", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([]));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await user.click(screen.getByRole("button", { name: /New link/ }));
    await user.type(screen.getByLabelText("Password (optional)"), "abc");
    await user.click(screen.getByRole("button", { name: /Create & copy link/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Password must be at least 4 characters"));
    expect(createShareLink).not.toHaveBeenCalled();
  });

  it("toasts a server error on create and keeps the form", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([]));
    vi.mocked(createShareLink).mockResolvedValue(fail("FORBIDDEN", "Links are disabled for restricted files"));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await user.click(screen.getByRole("button", { name: /New link/ }));
    await user.click(screen.getByRole("button", { name: /Create & copy link/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Links are disabled for restricted files"));
    expect(screen.getByLabelText("Label (optional)")).toBeInTheDocument();
  });

  it("cancel hides the form", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([]));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await user.click(screen.getByRole("button", { name: /New link/ }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Label (optional)")).not.toBeInTheDocument();
  });

  it("copies an active link and opens its QR code", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([link()]));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    const writeText = stubClipboard();
    await user.click(screen.getByRole("button", { name: "Copy link" }));
    expect(writeText).toHaveBeenCalledWith("http://localhost:3105/s/abc");
    await user.click(screen.getByRole("button", { name: "Show QR code" }));
    expect(await screen.findByRole("dialog", { name: "Scan to open" })).toHaveTextContent("Vendor review");
  });

  it("uses the native share sheet when available, moving QR into the menu", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    vi.mocked(listShareLinks).mockResolvedValue(ok([link()]));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    await user.click(await screen.findByRole("button", { name: "Share link" }));
    expect(share).toHaveBeenCalledWith({ title: "Vendor review", url: "http://localhost:3105/s/abc" });
    const menu = await openMenu(user, "Vendor review");
    expect(within(menu).getByRole("menuitem", { name: "QR code" })).toBeInTheDocument();
  });

  it("shows per-link activity", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([link()]));
    vi.mocked(getShareLinkActivity).mockResolvedValue(
      ok([
        { id: "a1", event: "DOWNLOAD", ip: "10.0.0.1", userAgent: "Firefox", detail: "report.pdf", createdAt: new Date().toISOString() },
        { id: "a2", event: "VIEW", ip: null, userAgent: null, detail: null, createdAt: new Date().toISOString() },
      ]),
    );
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    await user.click(within(await openMenu(user, "Vendor review")).getByRole("menuitem", { name: "Activity" }));
    expect(getShareLinkActivity).toHaveBeenCalledWith({ linkId: "l1" });
    expect(await screen.findByText("Downloaded")).toBeInTheDocument();
    expect(screen.getByText("· report.pdf", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("Firefox · 10.0.0.1")).toBeInTheDocument();
    expect(screen.getByText("Opened")).toBeInTheDocument();
    expect(screen.getByText("Unknown client")).toBeInTheDocument();

    await user.click(within(await openMenu(user, "Vendor review")).getByRole("menuitem", { name: "Hide activity" }));
    expect(screen.queryByText("Downloaded")).not.toBeInTheDocument();
  });

  it.each([
    ["there is none", ok([]), "No activity yet."],
    ["it cannot be loaded", fail("FORBIDDEN", "no"), /Activity could not be loaded/],
  ])("says so when %s in the activity", async (_case, result, text) => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([link()]));
    vi.mocked(getShareLinkActivity).mockResolvedValue(result);
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    await user.click(within(await openMenu(user, "Vendor review")).getByRole("menuitem", { name: "Activity" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it("edits a link's settings with keep-current defaults", async () => {
    const original = link({ hasPassword: true, maxViews: 5, allowDownload: false });
    vi.mocked(listShareLinks).mockResolvedValue(ok([original]));
    vi.mocked(updateShareLink).mockResolvedValue(ok({ ...original, label: "Renamed" }));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    await user.click(within(await openMenu(user, "Vendor review")).getByRole("menuitem", { name: "Edit settings" }));

    const dialog = await screen.findByRole("dialog", { name: "Edit link settings" });
    const label = within(dialog).getByLabelText("Label (optional)");
    expect(label).toHaveValue("Vendor review");
    expect(within(dialog).getByLabelText("Open limit")).toHaveValue(5);
    expect(within(dialog).getByRole("switch", { name: /Allow downloads/ })).not.toBeChecked();
    expect(within(dialog).getByRole("combobox")).toHaveTextContent("Keep current expiry");
    await user.clear(label);
    await user.type(label, "Renamed");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(updateShareLink).toHaveBeenCalledWith({
      linkId: "l1",
      label: "Renamed",
      maxViews: 5,
      maxDownloads: null,
      allowDownload: false,
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Link updated"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Renamed")).toBeInTheDocument();
  });

  it("toasts a failed edit and keeps the dialog open", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([link()]));
    vi.mocked(updateShareLink).mockResolvedValue(fail("NOT_FOUND", "Link not found"));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    await user.click(within(await openMenu(user, "Vendor review")).getByRole("menuitem", { name: "Edit settings" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Link not found"));
    expect(screen.getByRole("dialog", { name: "Edit link settings" })).toBeInTheDocument();
  });

  it("regenerates a link after confirmation and copies the new url", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([link()]));
    vi.mocked(regenerateShareLink).mockResolvedValue(ok(link({ url: "http://localhost:3105/s/fresh" })));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    const writeText = stubClipboard();
    await user.click(within(await openMenu(user, "Vendor review")).getByRole("menuitem", { name: "Regenerate link" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Regenerate this link?" });
    await user.click(within(dialog).getByRole("button", { name: "Regenerate" }));
    expect(regenerateShareLink).toHaveBeenCalledWith({ linkId: "l1" });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("New address created and copied. The old one no longer works."),
    );
    expect(writeText).toHaveBeenCalledWith("http://localhost:3105/s/fresh");
    expect(screen.getByText("http://localhost:3105/s/fresh")).toBeInTheDocument();
  });

  it("revokes a link after confirmation and reloads the list", async () => {
    vi.mocked(listShareLinks)
      .mockResolvedValueOnce(ok([link()]))
      .mockResolvedValueOnce(ok([link({ revokedAt: new Date().toISOString() })]));
    vi.mocked(revokeShareLink).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    await user.click(within(await openMenu(user, "Vendor review")).getByRole("menuitem", { name: "Revoke" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Revoke this link?" });
    await user.click(within(dialog).getByRole("button", { name: "Revoke link" }));
    expect(revokeShareLink).toHaveBeenCalledWith({ linkId: "l1" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Link revoked"));
    expect(listShareLinks).toHaveBeenCalledTimes(2);
    expect(await within(row("Vendor review")).findByText("Revoked")).toBeInTheDocument();
  });

  it("revoked links only offer activity", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([link({ revokedAt: new Date().toISOString() })]));
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("Vendor review");
    const menu = await openMenu(user, "Vendor review");
    expect(within(menu).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Activity"]);
  });

  it("resends an email link, reporting success and failure", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([link({ label: null, recipientEmail: "bob@example.com" })]));
    vi.mocked(resendShareEmail).mockResolvedValueOnce(ok({ success: true }) as never);
    const { user } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} />);
    await screen.findByText("bob@example.com");
    await user.click(within(await openMenu(user, "bob@example.com")).getByRole("menuitem", { name: "Resend email" }));
    expect(resendShareEmail).toHaveBeenCalledWith({ linkId: "l1" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Email sent again to bob@example.com"));

    vi.mocked(resendShareEmail).mockResolvedValueOnce(fail("BAD_REQUEST", "Email is not configured on this server"));
    await user.click(within(await openMenu(user, "bob@example.com")).getByRole("menuitem", { name: "Resend email" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Email is not configured on this server"));
  });

  it("reloads when refreshKey changes", async () => {
    vi.mocked(listShareLinks).mockResolvedValue(ok([]));
    const { rerender } = setup(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} refreshKey={0} />);
    await waitFor(() => expect(listShareLinks).toHaveBeenCalledTimes(1));
    rerender(<ShareLinksPanel target={{ kind: "FILE", fileId: "f1" }} refreshKey={1} />);
    await waitFor(() => expect(listShareLinks).toHaveBeenCalledTimes(2));
  });
});
