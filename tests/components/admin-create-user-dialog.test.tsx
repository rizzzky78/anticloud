import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { createUserAccount } from "@/actions/admin-users";
import { AdminCreateUserDialog } from "@/components/admin-create-user-dialog";
import { comboboxShowing, deferred, fail, ok, setup } from "../helpers/components-render";
import { routerMock } from "../helpers/next-runtime";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/admin-users", () => ({ createUserAccount: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

const PASSWORD = "correct-horse-battery";

async function openDialog(canCreateSuperadmin = false) {
  const utils = setup(<AdminCreateUserDialog canCreateSuperadmin={canCreateSuperadmin} />);
  await utils.user.click(screen.getByRole("button", { name: "Add user" }));
  const dialog = await screen.findByRole("dialog", { name: "Add user" });
  return { ...utils, dialog };
}

async function fill(user: ReturnType<typeof setup>["user"], values: { name?: string; email?: string; username?: string; password?: string }) {
  if (values.name) await user.type(screen.getByLabelText("Full name"), values.name);
  if (values.email) await user.type(screen.getByLabelText("Email"), values.email);
  if (values.username) await user.type(screen.getByLabelText("Username (optional)"), values.username);
  if (values.password) await user.type(screen.getByLabelText("Initial password"), values.password);
}

describe("<AdminCreateUserDialog>", () => {
  it("opens an empty form with Viewer as the default role", async () => {
    const { dialog } = await openDialog();
    expect(screen.getByLabelText("Full name")).toHaveValue("");
    expect(screen.getByLabelText("Email")).toHaveAttribute("type", "email");
    expect(screen.getByLabelText("Initial password")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Initial password")).toHaveAttribute("placeholder", "At least 12 characters");
    expect(comboboxShowing("Viewer", dialog)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Create account" })).toBeDisabled();
  });

  it("keeps Create disabled until name, email and a 12+ character password are given", async () => {
    const { user, dialog } = await openDialog();
    const submit = within(dialog).getByRole("button", { name: "Create account" });
    await fill(user, { name: "   " });
    await fill(user, { email: "ana@example.com", password: PASSWORD });
    expect(submit).toBeDisabled(); // whitespace-only name

    await user.clear(screen.getByLabelText("Full name"));
    await fill(user, { name: "Ana" });
    await user.clear(screen.getByLabelText("Initial password"));
    await fill(user, { password: "elevenchars" });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText("Initial password"), "!");
    expect(submit).toBeEnabled();
  });

  it("offers Superadmin only when allowed", async () => {
    const { user, dialog } = await openDialog(false);
    await user.click(comboboxShowing("Viewer", dialog));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Admin", "Viewer", "Guest"]);
  });

  it("lists Superadmin first for superadmins", async () => {
    const { user, dialog } = await openDialog(true);
    await user.click(comboboxShowing("Viewer", dialog));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Superadmin", "Admin", "Viewer", "Guest"]);
  });

  it("creates the account with the chosen role, then closes, toasts and refreshes", async () => {
    vi.mocked(createUserAccount).mockResolvedValue(ok({ id: "u-new" }) as never);
    const { user, dialog } = await openDialog(true);
    await fill(user, { name: "Ana Lima", email: "ana@example.com", username: "ana", password: PASSWORD });
    await user.click(comboboxShowing("Viewer", dialog));
    await user.click(screen.getByRole("option", { name: "Admin" }));
    await user.click(within(dialog).getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Account created for Ana Lima"));
    expect(createUserAccount).toHaveBeenCalledWith({
      name: "Ana Lima",
      email: "ana@example.com",
      username: "ana",
      password: PASSWORD,
      role: "ADMIN",
    });
    expect(routerMock.refresh).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Reopening shows a reset form.
    await user.click(screen.getByRole("button", { name: "Add user" }));
    await screen.findByRole("dialog", { name: "Add user" });
    expect(screen.getByLabelText("Full name")).toHaveValue("");
    expect(comboboxShowing("Viewer")).toBeInTheDocument();
  });

  it("sends username as undefined when left blank and submits on Enter", async () => {
    vi.mocked(createUserAccount).mockResolvedValue(ok({ id: "u-new" }) as never);
    const { user } = await openDialog();
    await fill(user, { name: "Bo", email: "bo@example.com", password: PASSWORD });
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(createUserAccount).toHaveBeenCalledWith({
        name: "Bo",
        email: "bo@example.com",
        username: undefined,
        password: PASSWORD,
        role: "VIEWER",
      }),
    );
  });

  it("shows a spinner and disables both buttons while creating", async () => {
    const pending = deferred<Awaited<ReturnType<typeof createUserAccount>>>();
    vi.mocked(createUserAccount).mockReturnValue(pending.promise);
    const { user, dialog } = await openDialog();
    await fill(user, { name: "Bo", email: "bo@example.com", password: PASSWORD });
    await user.click(within(dialog).getByRole("button", { name: "Create account" }));

    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: "Create account" })).not.toBeInTheDocument();
    pending.resolve(ok({ id: "u" }) as never);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("keeps the dialog open with the form intact and toasts the server error", async () => {
    vi.mocked(createUserAccount).mockResolvedValue(fail("CONFLICT", "Email is already registered"));
    const { user, dialog } = await openDialog();
    await fill(user, { name: "Bo", email: "taken@example.com", password: PASSWORD });
    await user.click(within(dialog).getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Email is already registered"));
    expect(toast.success).not.toHaveBeenCalled();
    expect(routerMock.refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Add user" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveValue("taken@example.com");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Create account" })).toBeEnabled());
  });

  it("Cancel closes the dialog without calling the server", async () => {
    const { user, dialog } = await openDialog();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(createUserAccount).not.toHaveBeenCalled();
  });
});
