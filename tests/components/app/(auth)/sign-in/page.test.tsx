import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { signIn } from "@/lib/auth-client";
import { SignInForm } from "@/app/(auth)/sign-in/sign-in-form";
import { deferred, setup } from "../../../../helpers/components-render";
import { routerMock } from "../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({ signIn: { email: vi.fn(), username: vi.fn() } }));

beforeEach(() => vi.clearAllMocks());

type AuthResult = { data: unknown; error: { status: number; message?: string } | null };
const success = (data: unknown = { user: { id: "u1" } }): AuthResult => ({ data, error: null });
const failure = (status: number, message?: string): AuthResult => ({ data: null, error: { status, message } });

async function submit(credential: string, password: string) {
  const utils = setup(<SignInForm allowSignUp />);
  if (credential) await utils.user.type(screen.getByLabelText("Email or Username"), credential);
  if (password) await utils.user.type(screen.getByLabelText("Password"), password);
  await utils.user.click(screen.getByRole("button", { name: "Sign in" }));
  return utils;
}

describe("Sign-in page", () => {
  it("renders the form with links to guest browsing and sign-up", () => {
    setup(<SignInForm allowSignUp />);
    expect(screen.getByRole("heading", { level: 1, name: "Sign in" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email or Username")).toHaveAttribute("autocomplete", "username");
    expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
    expect(screen.getByRole("link", { name: "Continue as guest" })).toHaveAttribute("href", "/public");
    expect(screen.getByRole("link", { name: "Sign up" })).toHaveAttribute("href", "/sign-up");
  });

  it("validates both fields before calling the server", async () => {
    await submit("", "");
    const alerts = screen.getAllByRole("alert").map((a) => a.textContent);
    expect(alerts).toEqual(["Email or username is required", "Password is required"]);
    expect(signIn.email).not.toHaveBeenCalled();
    expect(signIn.username).not.toHaveBeenCalled();
  });

  it("flags only the missing field", async () => {
    await submit("ana", "");
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual(["Password is required"]);
  });

  it("signs in by email when the credential contains @", async () => {
    vi.mocked(signIn.email).mockResolvedValue(success() as never);
    await submit("ana@example.com", "pw-1234567890");
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files"));
    expect(signIn.email).toHaveBeenCalledWith({ email: "ana@example.com", password: "pw-1234567890" });
    expect(signIn.username).not.toHaveBeenCalled();
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("signs in by username otherwise", async () => {
    vi.mocked(signIn.username).mockResolvedValue(success() as never);
    await submit("ana_lima", "pw");
    await waitFor(() => expect(signIn.username).toHaveBeenCalledWith({ username: "ana_lima", password: "pw" }));
    expect(signIn.email).not.toHaveBeenCalled();
  });

  it("continues to the two-factor step when required", async () => {
    vi.mocked(signIn.email).mockResolvedValue(success({ twoFactorRedirect: true }) as never);
    await submit("ana@example.com", "pw");
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/two-factor"));
    expect(routerMock.push).toHaveBeenCalledTimes(1);
    expect(routerMock.refresh).not.toHaveBeenCalled();
  });

  it("shows a spinner and disables submit while signing in", async () => {
    const pending = deferred<AuthResult>();
    vi.mocked(signIn.username).mockReturnValue(pending.promise as never);
    await submit("ana", "pw");
    expect(screen.getByRole("button", { name: /Signing in…/ })).toBeDisabled();
    pending.resolve(success());
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files"));
  });

  it("shows the rate-limit alert on 429 and clears it on the next attempt", async () => {
    vi.mocked(signIn.username).mockResolvedValueOnce(failure(429, "Too many requests") as never);
    const { user } = await submit("ana", "pw");
    expect(await screen.findByText("Too many attempts")).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    expect(routerMock.push).not.toHaveBeenCalled();

    const pending = deferred<AuthResult>();
    vi.mocked(signIn.username).mockReturnValueOnce(pending.promise as never);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.queryByText("Too many attempts")).not.toBeInTheDocument();
    pending.resolve(success());
  });

  it("surfaces the server reason for a 403 (e.g. disabled account)", async () => {
    vi.mocked(signIn.email).mockResolvedValue(failure(403, "Your account has been disabled") as never);
    await submit("ana@example.com", "pw");
    expect(await screen.findByText("Your account has been disabled")).toBeInTheDocument();
    expect(screen.getByText("Sign in blocked")).toBeInTheDocument();
  });

  it.each([
    ["wrong credentials (401)", failure(401, "Invalid email or password")],
    ["a 403 without a message", failure(403)],
  ])("shows a generic error for %s", async (_label, result) => {
    vi.mocked(signIn.email).mockResolvedValue(result as never);
    await submit("ana@example.com", "pw");
    expect(await screen.findByText("Couldn't sign you in")).toBeInTheDocument();
    expect(routerMock.push).not.toHaveBeenCalled();
  });
});
