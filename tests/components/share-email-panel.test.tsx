import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { getShareEmailEnabled, shareByEmail } from "@/actions/share-links";
import { ShareEmailPanel } from "@/components/share-email-panel";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/share-links", () => ({ getShareEmailEnabled: vi.fn(), shareByEmail: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getShareEmailEnabled).mockResolvedValue(ok(true));
});

const FILE = { kind: "FILE" as const, fileId: "f1" };
const to = () => screen.getByLabelText("To");

async function renderReady(ui: React.ReactElement) {
  const utils = setup(ui);
  await screen.findByText("Send by email");
  return utils;
}

describe("<ShareEmailPanel>", () => {
  it("shows a loader, then a setup notice when email is not configured", async () => {
    vi.mocked(getShareEmailEnabled).mockResolvedValue(ok(false));
    setup(<ShareEmailPanel target={FILE} />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(await screen.findByText("Email is not set up")).toBeInTheDocument();
    expect(screen.queryByLabelText("To")).not.toBeInTheDocument();
  });

  it("treats a failed capability check as disabled", async () => {
    vi.mocked(getShareEmailEnabled).mockResolvedValue(fail("UNAUTHORIZED", "Sign in"));
    setup(<ShareEmailPanel target={FILE} />);
    expect(await screen.findByText("Email is not set up")).toBeInTheDocument();
  });

  it("adds recipients on Enter, comma and blur; lowercases, dedupes and allows removal", async () => {
    const { user } = await renderReady(<ShareEmailPanel target={FILE} />);
    await user.type(to(), "Bob@Example.com{Enter}");
    await user.type(to(), "carol@example.com,");
    await user.type(to(), "bob@example.com;");
    await user.type(to(), "dave@example.com");
    await user.tab();
    for (const e of ["bob@example.com", "carol@example.com", "dave@example.com"]) {
      expect(screen.getByRole("button", { name: `Remove ${e}` })).toBeInTheDocument();
    }
    expect(screen.getAllByRole("button", { name: /^Remove / })).toHaveLength(3);
    expect(screen.getByRole("button", { name: /Send 3 links/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove carol@example.com" }));
    expect(screen.queryByRole("button", { name: "Remove carol@example.com" })).not.toBeInTheDocument();
  });

  it("keeps invalid addresses in the input and toasts them", async () => {
    const { user } = await renderReady(<ShareEmailPanel target={FILE} />);
    await user.type(to(), "ok@example.com nope{Enter}");
    expect(screen.getByRole("button", { name: "Remove ok@example.com" })).toBeInTheDocument();
    expect(to()).toHaveValue("nope");
    expect(toast.error).toHaveBeenCalledWith("Not a valid email: nope", { id: "share-email-invalid" });
  });

  it("splits a pasted list into recipients", async () => {
    await renderReady(<ShareEmailPanel target={FILE} />);
    fireEvent.paste(to(), { clipboardData: { getData: () => "a@x.io, b@x.io\nc@x.io" } });
    expect(screen.getAllByRole("button", { name: /^Remove / })).toHaveLength(3);
  });

  it("pre-fills a valid initial email only", async () => {
    const { rerender } = await renderReady(<ShareEmailPanel target={FILE} initialEmail=" Eve@Example.com " />);
    expect(screen.getByRole("button", { name: "Remove eve@example.com" })).toBeInTheDocument();
    rerender(<ShareEmailPanel target={FILE} initialEmail="not-an-email" />);
    expect(screen.getAllByRole("button", { name: /^Remove / })).toHaveLength(1);
  });

  it("requires at least one recipient", async () => {
    const { user } = await renderReady(<ShareEmailPanel target={FILE} />);
    await user.click(screen.getByRole("button", { name: /Send link/ }));
    expect(toast.error).toHaveBeenCalledWith("Add at least one email address");
    expect(shareByEmail).not.toHaveBeenCalled();
  });

  it("sends a file link with message, open cap and OTP; a typed address is added on blur", async () => {
    const pending = deferred<never>();
    vi.mocked(shareByEmail).mockReturnValue(pending.promise);
    const onSent = vi.fn();
    const { user } = await renderReady(<ShareEmailPanel target={FILE} onSent={onSent} />);
    await user.type(to(), "a@x.io{Enter}");
    await user.type(to(), "B@x.io");
    await user.type(screen.getByLabelText("Message (optional)"), "  Please review  ");
    const [opens] = screen.getAllByRole("combobox");
    expect(opens).toHaveTextContent("Once (single use)");
    await user.click(opens);
    await user.click(await screen.findByRole("option", { name: "3 times" }));
    await user.click(screen.getByRole("switch", { name: /Verify with an emailed code/ }));
    await user.click(screen.getByRole("button", { name: /Send 2 links/ }));

    expect(shareByEmail).toHaveBeenCalledWith({
      link: expect.objectContaining({
        kind: "FILE",
        fileId: "f1",
        label: "",
        password: "",
        maxViews: 3,
        maxDownloads: null,
        allowDownload: true,
        expiresAt: expect.any(String),
      }),
      emails: ["a@x.io", "b@x.io"],
      message: "Please review",
      requireOtp: true,
    });
    expect(to()).toBeDisabled();

    pending.resolve(ok({ sent: ["a@x.io", "b@x.io"], failed: [] }) as never);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Sent to 2 recipients"));
    expect(onSent).toHaveBeenCalled();
    expect(screen.queryAllByRole("button", { name: /^Remove / })).toHaveLength(0);
    expect(screen.getByLabelText("Message (optional)")).toHaveValue("");
  });

  it("sends unlimited opens as no cap and omits an empty message", async () => {
    vi.mocked(shareByEmail).mockResolvedValue(ok({ sent: ["a@x.io"], failed: [] }));
    const { user } = await renderReady(<ShareEmailPanel target={FILE} />);
    await user.type(to(), "a@x.io{Enter}");
    await user.click(screen.getAllByRole("combobox")[0]);
    await user.click(await screen.findByRole("option", { name: "Unlimited until it expires" }));
    await user.click(screen.getByRole("button", { name: /Send link/ }));
    expect(shareByEmail).toHaveBeenCalledWith(
      expect.objectContaining({ link: expect.objectContaining({ maxViews: null }), message: undefined, requireOtp: false }),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Sent to 1 recipient"));
  });

  it("stays open for a retry when only some addresses were sent", async () => {
    vi.mocked(shareByEmail).mockResolvedValue(ok({ sent: ["a@x.io"], failed: ["b@x.io"] }));
    const onSent = vi.fn();
    const { user } = await renderReady(<ShareEmailPanel target={FILE} onSent={onSent} />);
    await user.type(to(), "a@x.io{Enter}");
    await user.type(to(), "b@x.io{Enter}");
    await user.click(screen.getByRole("button", { name: /Send 2 links/ }));
    await waitFor(() => expect(shareByEmail).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "Remove b@x.io" })).toBeInTheDocument();
    expect(onSent).not.toHaveBeenCalled();
  });

  it("keeps failed recipients for a retry and does not call onSent when none were sent", async () => {
    vi.mocked(shareByEmail).mockResolvedValue(ok({ sent: [], failed: ["a@x.io"], failedReason: "Too many emails sent" }));
    const onSent = vi.fn();
    const { user } = await renderReady(<ShareEmailPanel target={FILE} onSent={onSent} />);
    await user.type(to(), "a@x.io{Enter}");
    await user.type(screen.getByLabelText("Message (optional)"), "hi");
    await user.click(screen.getByRole("button", { name: /Send link/ }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not send to a@x.io", { description: "Too many emails sent" }),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Remove a@x.io" })).toBeInTheDocument();
    expect(screen.getByLabelText("Message (optional)")).toHaveValue("hi");
  });

  it("refuses to send while the input holds an invalid address", async () => {
    const { user } = await renderReady(<ShareEmailPanel target={FILE} />);
    await user.type(to(), "a@x.io{Enter}");
    await user.type(to(), "bad");
    await user.click(screen.getByRole("button", { name: /Send link/ }));
    expect(shareByEmail).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Not a valid email: bad", { id: "share-email-invalid" });
  });

  it("toasts a server error", async () => {
    vi.mocked(shareByEmail).mockResolvedValue(fail("FORBIDDEN", "You cannot share this file"));
    const { user } = await renderReady(<ShareEmailPanel target={FILE} />);
    await user.type(to(), "a@x.io{Enter}");
    await user.click(screen.getByRole("button", { name: /Send link/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You cannot share this file"));
  });

  it("folders can be shared or sent as an upload request", async () => {
    vi.mocked(shareByEmail).mockResolvedValue(ok({ sent: ["a@x.io"], failed: [] }));
    const { user } = await renderReady(<ShareEmailPanel target={{ kind: "FOLDER", folderPath: "/inbox" }} />);
    const group = screen.getByRole("radiogroup", { name: "What to send" });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Share the folder" })).toHaveAttribute("aria-checked", "true");
    await user.click(screen.getByRole("radio", { name: "Ask for files" }));
    expect(screen.getByRole("radio", { name: "Ask for files" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText("Message (optional)")).toHaveAttribute("placeholder", "What should they upload?");
    expect(screen.queryByText("Each link can be opened")).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Upload limit"), "2");
    await user.type(to(), "a@x.io{Enter}");
    await user.click(screen.getByRole("button", { name: /Send link/ }));
    expect(shareByEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        link: expect.objectContaining({ kind: "REQUEST", folderPath: "/inbox", maxUploads: 2, allowedExtensions: [] }),
      }),
    );
  });
});
