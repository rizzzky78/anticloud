import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { signUp } from "@/lib/auth-client";
import SignUpPage from "@/app/(auth)/sign-up/page";
import { deferred, setup } from "../../../../helpers/components-render";
import { routerMock } from "../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({ signUp: { email: vi.fn() } }));

beforeEach(() => vi.clearAllMocks());

type AuthResult = { data: unknown; error: { status: number; message?: string } | null };
const PASSWORD = "Correct-horse-9";
const valid = { name: "Ana Lima", username: "ana_lima", email: "ana@example.com", password: PASSWORD, confirm: PASSWORD };
const LABELS = {
  name: "Full Name",
  username: "Username",
  email: "Email",
  password: "Password",
  confirm: "Confirm Password",
} as const;

async function fillAndSubmit(values: Partial<typeof valid>) {
  const utils = setup(<SignUpPage />);
  for (const [key, label] of Object.entries(LABELS)) {
    const v = values[key as keyof typeof valid];
    if (!v) continue;
    // Paste long values: typing 100+ characters key by key is slow under load.
    if (v.length > 40) {
      await utils.user.click(screen.getByLabelText(label));
      await utils.user.paste(v);
    } else {
      await utils.user.type(screen.getByLabelText(label), v);
    }
  }
  await utils.user.click(screen.getByRole("button", { name: "Create account" }));
  return utils;
}

const alerts = () => screen.queryAllByRole("alert").map((a) => a.textContent);

describe("Sign-up page", () => {
  it("renders every field and a link back to sign-in", () => {
    setup(<SignUpPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Create account" })).toBeInTheDocument();
    for (const label of Object.values(LABELS)) expect(screen.getByLabelText(label)).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
  });

  it("reports every missing field", async () => {
    await fillAndSubmit({});
    expect(alerts()).toEqual([
      "Name must be at least 2 characters",
      "Username must be at least 3 characters",
      "Invalid email address",
      "Password must be at least 12 characters",
      "Please confirm your password",
    ]);
    expect(signUp.email).not.toHaveBeenCalled();
  });

  it.each([
    ["username with spaces", { username: "ana lima" }, "Only letters, numbers, underscores, and hyphens allowed"],
    ["username over 30 chars", { username: "a".repeat(31) }, "Username must be at most 30 characters"],
    // "ana@example" passes the browser email check but not zod (no TLD).
    ["malformed email", { email: "ana@example" }, "Invalid email address"],
    ["password without uppercase", { password: "correct-horse-9", confirm: "correct-horse-9" }, "Must contain at least one uppercase letter"],
    ["password without a number", { password: "Correct-horse-x", confirm: "Correct-horse-x" }, "Must contain at least one number"],
    ["password over 128 chars", { password: `A1${"x".repeat(127)}`, confirm: `A1${"x".repeat(127)}` }, "Password must be at most 128 characters"],
    ["mismatched confirmation", { confirm: "Correct-horse-8" }, "Passwords do not match"],
  ])("rejects a %s", async (_label, override, message) => {
    await fillAndSubmit({ ...valid, ...override });
    expect(alerts()).toEqual([message]);
    expect(signUp.email).not.toHaveBeenCalled();
  });

  it("lets the browser block an address without @ before validating", async () => {
    await fillAndSubmit({ ...valid, email: "ana" });
    expect(screen.getByLabelText("Email")).toBeInvalid();
    expect(signUp.email).not.toHaveBeenCalled();
  });

  it("creates the account (without the confirmation) and enters the app", async () => {
    vi.mocked(signUp.email).mockResolvedValue({ data: { user: { id: "u1" } }, error: null } as never);
    await fillAndSubmit(valid);
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files"));
    expect(signUp.email).toHaveBeenCalledWith({
      name: "Ana Lima",
      username: "ana_lima",
      email: "ana@example.com",
      password: PASSWORD,
    });
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("shows a spinner while creating", async () => {
    const pending = deferred<AuthResult>();
    vi.mocked(signUp.email).mockReturnValue(pending.promise as never);
    await fillAndSubmit(valid);
    expect(screen.getByRole("button", { name: /Creating account…/ })).toBeDisabled();
    pending.resolve({ data: {}, error: null });
    await waitFor(() => expect(routerMock.push).toHaveBeenCalled());
  });

  it("shows the rate-limit alert on 429", async () => {
    vi.mocked(signUp.email).mockResolvedValue({ data: null, error: { status: 429, message: "Too many requests" } } as never);
    await fillAndSubmit(valid);
    expect(await screen.findByText("Too many attempts")).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("surfaces the server reason (taken email, sign-up disabled)", async () => {
    vi.mocked(signUp.email).mockResolvedValue({ data: null, error: { status: 422, message: "User already exists" } } as never);
    await fillAndSubmit(valid);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("User already exists"));
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it("falls back to a generic error without a reason", async () => {
    vi.mocked(signUp.email).mockResolvedValue({ data: null, error: { status: 500, message: "" } } as never);
    await fillAndSubmit(valid);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Sign up failed. Please try again."));
  });
});
