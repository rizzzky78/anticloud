import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { openShareLink, sendShareOtp } from "@/actions/share-links";
import { ShareGate } from "@/components/share-gate";
import { deferred, fail, ok, setup } from "../helpers/components-render";
import { routerMock } from "../helpers/next-runtime";

vi.mock("@/actions/share-links", () => ({ openShareLink: vi.fn(), sendShareOtp: vi.fn() }));

// input-otp probes the caret position with elementFromPoint, which jsdom lacks.
document.elementFromPoint ??= () => null;

beforeEach(() => vi.clearAllMocks());

type Props = React.ComponentProps<typeof ShareGate>;
function renderGate(props: Partial<Props> = {}) {
  return setup(<ShareGate token="tok-1" needsPassword={false} otpEmail={null} opensLeft={null} {...props} />);
}
const openButton = () => screen.getByRole("button", { name: "Open" });
const codeInput = () => screen.getByRole("textbox", { name: "One-time code" });

describe("<ShareGate>", () => {
  describe("capped link only", () => {
    it("explains the remaining opens and opens with no credentials", async () => {
      vi.mocked(openShareLink).mockResolvedValue(ok({ ok: true }));
      const { user } = renderGate({ opensLeft: 3 });
      expect(screen.getByText(/This link can be opened 3 more times\./)).toBeInTheDocument();
      expect(screen.queryByLabelText(/password protected/)).not.toBeInTheDocument();
      expect(openButton()).toBeEnabled();
      await user.click(openButton());
      await waitFor(() => expect(routerMock.refresh).toHaveBeenCalled());
      expect(openShareLink).toHaveBeenCalledWith({ token: "tok-1", password: undefined, code: undefined });
    });

    it("uses the singular for the last open", () => {
      renderGate({ opensLeft: 1 });
      expect(screen.getByText(/can be opened 1 more time\./)).toBeInTheDocument();
    });

    it("shows the refusal when the link was used up meanwhile", async () => {
      vi.mocked(openShareLink).mockResolvedValue(ok({ ok: false, message: "This link is no longer available." }));
      const { user } = renderGate({ opensLeft: 1 });
      await user.click(openButton());
      expect(await screen.findByRole("alert")).toHaveTextContent("This link is no longer available.");
      expect(routerMock.refresh).not.toHaveBeenCalled();
    });
  });

  describe("password", () => {
    it("requires a password, then sends it", async () => {
      vi.mocked(openShareLink).mockResolvedValue(ok({ ok: true }));
      const { user } = renderGate({ needsPassword: true });
      const input = screen.getByLabelText("This link is password protected");
      expect(input).toHaveAttribute("type", "password");
      expect(input).toHaveAttribute("maxLength", "128");
      expect(openButton()).toBeDisabled();
      await user.type(input, "s3cret");
      await user.keyboard("{Enter}");
      await waitFor(() => expect(routerMock.refresh).toHaveBeenCalled());
      expect(openShareLink).toHaveBeenCalledWith({ token: "tok-1", password: "s3cret", code: undefined });
    });

    it("shows a wrong-password message and keeps the input", async () => {
      vi.mocked(openShareLink).mockResolvedValue(ok({ ok: false, message: "Incorrect password." }));
      const { user } = renderGate({ needsPassword: true });
      await user.type(screen.getByLabelText("This link is password protected"), "nope");
      await user.click(openButton());
      expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect password.");
      expect(screen.getByLabelText("This link is password protected")).toHaveValue("nope");
    });

    it("falls back to a generic message when the server gives none", async () => {
      vi.mocked(openShareLink).mockResolvedValue(ok({ ok: false }));
      const { user } = renderGate({ needsPassword: true });
      await user.type(screen.getByLabelText("This link is password protected"), "x");
      await user.click(openButton());
      expect(await screen.findByRole("alert")).toHaveTextContent("Unable to open this link.");
    });

    it("shows a generic message when the action itself fails", async () => {
      vi.mocked(openShareLink).mockResolvedValue(fail("RATE_LIMITED", "Too many requests"));
      const { user } = renderGate({ needsPassword: true });
      await user.type(screen.getByLabelText("This link is password protected"), "x");
      await user.click(openButton());
      expect(await screen.findByRole("alert")).toHaveTextContent("Unable to open this link.");
    });

    it("disables the input and shows a spinner while opening, and clears the old error", async () => {
      vi.mocked(openShareLink).mockResolvedValueOnce(ok({ ok: false, message: "Incorrect password." }));
      const { user } = renderGate({ needsPassword: true });
      await user.type(screen.getByLabelText("This link is password protected"), "x");
      await user.click(openButton());
      await screen.findByRole("alert");

      const pending = deferred<Awaited<ReturnType<typeof openShareLink>>>();
      vi.mocked(openShareLink).mockReturnValueOnce(pending.promise);
      await user.click(openButton());
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByLabelText("This link is password protected")).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument();
      pending.resolve(ok({ ok: true }));
      await waitFor(() => expect(routerMock.refresh).toHaveBeenCalled());
    });
  });

  describe("email code", () => {
    it("names the masked recipient and requires a 6-digit code", async () => {
      const { user } = renderGate({ otpEmail: "a***@example.com" });
      expect(screen.getByText("This link was sent to a***@example.com. We will email a one-time code there.")).toBeInTheDocument();
      expect(openButton()).toBeDisabled();
      await user.type(codeInput(), "12345");
      expect(openButton()).toBeDisabled();
      await user.type(codeInput(), "6");
      expect(openButton()).toBeEnabled();
    });

    it("ignores non-digits typed into the code", async () => {
      const { user } = renderGate({ otpEmail: "a***@example.com" });
      await user.type(codeInput(), "12ab34");
      expect(codeInput()).toHaveValue("1234");
    });

    it("sends a code and switches to Resend with the server's notice", async () => {
      vi.mocked(sendShareOtp).mockResolvedValue(ok({ ok: true, message: "We sent a 6-digit code to a***@example.com." }));
      const { user } = renderGate({ otpEmail: "a***@example.com" });
      await user.click(screen.getByRole("button", { name: "Send code" }));
      expect(await screen.findByText("We sent a 6-digit code to a***@example.com.")).toBeInTheDocument();
      expect(sendShareOtp).toHaveBeenCalledWith({ token: "tok-1" });
      await waitFor(() => expect(screen.getByRole("button", { name: "Resend code" })).toBeEnabled());
    });

    it("shows a send refusal (rate limit) as an alert", async () => {
      vi.mocked(sendShareOtp).mockResolvedValue(ok({ ok: false, message: "Too many codes requested. Try again later." }));
      const { user } = renderGate({ otpEmail: "a***@example.com" });
      await user.click(screen.getByRole("button", { name: "Send code" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Too many codes requested. Try again later.");
      await waitFor(() => expect(screen.getByRole("button", { name: "Send code" })).toBeInTheDocument());
    });

    it("shows a generic alert when sending fails outright", async () => {
      vi.mocked(sendShareOtp).mockResolvedValue(fail("INTERNAL", "SMTP down"));
      const { user } = renderGate({ otpEmail: "a***@example.com" });
      await user.click(screen.getByRole("button", { name: "Send code" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("The code could not be sent. Try again later.");
    });

    it("disables Send while a code request is in flight", async () => {
      const pending = deferred<Awaited<ReturnType<typeof sendShareOtp>>>();
      vi.mocked(sendShareOtp).mockReturnValue(pending.promise);
      const { user } = renderGate({ otpEmail: "a***@example.com" });
      await user.click(screen.getByRole("button", { name: "Send code" }));
      expect(screen.queryByRole("button", { name: "Send code" })).not.toBeInTheDocument();
      pending.resolve(ok({ ok: true, message: "Sent." }));
      expect(await screen.findByRole("button", { name: "Resend code" })).toBeInTheDocument();
    });

    it("submits password and code together when both are required", async () => {
      vi.mocked(openShareLink).mockResolvedValue(ok({ ok: true }));
      const { user } = renderGate({ otpEmail: "a***@example.com", needsPassword: true, opensLeft: 2 });
      await user.type(codeInput(), "654321");
      expect(openButton()).toBeDisabled(); // still needs the password
      await user.type(screen.getByLabelText("This link is password protected"), "pw");
      await user.click(openButton());
      await waitFor(() =>
        expect(openShareLink).toHaveBeenCalledWith({ token: "tok-1", password: "pw", code: "654321" }),
      );
      expect(routerMock.refresh).toHaveBeenCalled();
    });

    it("shows a wrong-code message", async () => {
      vi.mocked(openShareLink).mockResolvedValue(ok({ ok: false, message: "That code is not valid or has expired." }));
      const { user } = renderGate({ otpEmail: "a***@example.com" });
      await user.type(codeInput(), "000000");
      await user.click(openButton());
      expect(await screen.findByRole("alert")).toHaveTextContent("That code is not valid or has expired.");
    });
  });
});
