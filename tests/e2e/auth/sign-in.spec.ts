import { test, expect } from "../support/fixtures";
import {
  anonymousContext,
  clientIp,
  expectToast,
  freshAccount,
  signInViaForm,
} from "../support/e2e-helpers";

test.describe("sign-in", () => {
  // Own client address: Better-Auth limits sign-ins per IP (5 / minute).
  test.use({ storageState: { cookies: [], origins: [] }, extraHTTPHeaders: { "x-forwarded-for": clientIp() } });

  test("redirects anonymous visitors to /sign-in", async ({ page }) => {
    await page.goto("/files");
    await expect(page).toHaveURL(/\/sign-in/);
  });

  test("redirects every protected page to /sign-in", async ({ page }) => {
    for (const path of ["/recent", "/starred", "/shared", "/settings", "/trash", "/storage", "/admin/users"]) {
      await page.goto(path);
      await expect(page, path).toHaveURL(/\/sign-in$/);
    }
  });

  test("validates the form before calling the server", async ({ page }) => {
    await page.goto("/sign-in");
    await page.getByRole("button", { name: /^sign in$/i }).click();
    await expect(page.getByText("Email or username is required")).toBeVisible();
    await expect(page.getByText("Password is required")).toBeVisible();
  });

  test("rejects a wrong password", async ({ page, accounts }) => {
    await signInViaForm(page, accounts.alice.username, "definitely-not-the-password");
    await expectToast(page, "Sign in failed. Please check your credentials.");
    await expect(page).toHaveURL(/\/sign-in/);
  });

  test("rejects an unknown username", async ({ page }) => {
    await signInViaForm(page, "nobody_by_this_name", "Whatever-Password-1");
    await expectToast(page, "Sign in failed. Please check your credentials.");
    await expect(page).toHaveURL(/\/sign-in/);
  });

  test("signs in with username and lands on /files", async ({ page, accounts }) => {
    await signInViaForm(page, accounts.alice.username, accounts.alice.password);
    await expect(page).toHaveURL(/\/files/);
  });

  test("offers guest browsing of public files", async ({ page }) => {
    await page.goto("/sign-in");
    await page.getByRole("link", { name: "Continue as guest" }).click();
    await expect(page).toHaveURL(/\/public$/);
  });
});

test.describe("signed-in session", () => {
  test("opens the file browser as alice", async ({ page }) => {
    await page.goto("/files");
    await expect(page).toHaveURL(/\/files/);
  });

  test("sends a signed-in user from the auth pages to /files", async ({ page }) => {
    for (const path of ["/sign-in", "/sign-up", "/two-factor"]) {
      await page.goto(path);
      await expect(page, path).toHaveURL(/\/files$/);
    }
  });
});

test.describe("sign-in by email and sign-out", () => {
  test("signs in with the email address, then signs out from the user menu", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "email");
    await account.context.clearCookies();
    const { page } = account;

    await signInViaForm(page, account.email, account.password);
    await expect(page).toHaveURL(/\/files/);

    await page.getByRole("button", { name: new RegExp(account.name) }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/sign-in/);

    await page.goto("/files");
    await expect(page).toHaveURL(/\/sign-in/);
    await account.context.close();
  });

  test("signs out from the settings page", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "out");
    const { page } = account;
    await page.goto("/settings?tab=security");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page).toHaveURL(/\/sign-in/);
    await page.goto("/settings");
    await expect(page).toHaveURL(/\/sign-in/);
    await account.context.close();
  });

  test("throttles an account after repeated failures", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "lock");
    // Each attempt from a new address: only the per-account throttle applies.
    for (let i = 0; i < 10; i++) {
      const ctx = await anonymousContext(browser);
      const res = await ctx.request.post("/api/auth/sign-in/username", {
        data: { username: account.username, password: "Wrong-Password-123" },
        headers: { origin: new URL(info.project.use.baseURL!).origin },
      });
      expect(res.status()).toBe(401);
      await ctx.close();
    }
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    // Even the right password is refused while the account is throttled.
    await signInViaForm(page, account.username, account.password);
    await expect(page.getByText("Too many attempts")).toBeVisible();
    await expect(page).toHaveURL(/\/sign-in/);
    await ctx.close();
    await account.context.close();
  });
});
