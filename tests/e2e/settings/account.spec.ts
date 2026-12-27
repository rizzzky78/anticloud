import { test, expect } from "../support/fixtures";
import {
  PNG_1X1,
  anonymousContext,
  expectToast,
  freshAccount,
  signInViaForm,
} from "../support/e2e-helpers";

test.describe("settings: sections", () => {
  test("opens Profile by default and switches sections through linkable tabs", async ({ page }) => {
    await page.goto("/settings");
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    await expect(page.getByRole("heading", { level: 2, name: "Profile" })).toBeVisible();
    await expect(nav.getByRole("link", { name: /^Profile/ })).toHaveAttribute("aria-current", "page");

    await nav.getByRole("link", { name: /^Security/ }).click();
    await expect(page).toHaveURL(/\/settings\?tab=security$/);
    await expect(page.getByRole("heading", { level: 2, name: "Security" })).toBeFocused();
    await expect(page.getByText("Active sessions", { exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: /^Profile/ })).not.toHaveAttribute("aria-current", "page");

    // Deep links open their section directly; unknown tabs fall back to Profile.
    await page.goto("/settings?tab=appearance");
    await expect(page.getByRole("radiogroup", { name: "Color mode" })).toBeVisible();
    await page.goto("/settings?tab=nope");
    await expect(page.getByRole("heading", { level: 2, name: "Profile" })).toBeVisible();
    // The Google consent round-trip lands on Integrations.
    await page.goto("/settings?drive=error");
    await expect(page.getByRole("heading", { level: 2, name: "Integrations" })).toBeVisible();
    await expect(page).toHaveURL(/\/settings\?tab=integrations$/);
  });
});

test.describe("settings: password", () => {
  test("validates locally, rejects a wrong current password, then changes it", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "pw");
    const { page } = account;
    await page.goto("/settings?tab=security");

    const current = page.getByLabel("Current password");
    const next = page.getByLabel("New password", { exact: true });
    const confirm = page.getByLabel("Confirm new password");
    const submit = page.getByRole("button", { name: "Change password" });

    await expect(submit).toBeDisabled();

    await current.fill(account.password);
    await next.fill("Short-1");
    await confirm.fill("Short-1");
    await submit.click();
    await expectToast(page, "New password must be at least 12 characters");

    await next.fill("Brand-New-Password-42");
    await confirm.fill("Brand-New-Password-43");
    await submit.click();
    await expectToast(page, "New passwords do not match");

    await current.fill("Not-My-Password-1");
    await confirm.fill("Brand-New-Password-42");
    await submit.click();
    await expect(page.locator("[data-sonner-toast][data-type='error']").last()).toBeVisible();

    await current.fill(account.password);
    await next.fill("Brand-New-Password-42");
    await confirm.fill("Brand-New-Password-42");
    await submit.click();
    await expectToast(page, "Password changed");
    await expect(current).toHaveValue("");
    await account.context.close();

    // Old password no longer works; the new one does.
    const ctx = await anonymousContext(browser);
    const p = await ctx.newPage();
    await signInViaForm(p, account.username, account.password);
    await expect(p.getByRole("alert").filter({ hasText: "Couldn't sign you in" })).toBeVisible();
    await signInViaForm(p, account.username, "Brand-New-Password-42");
    await expect(p).toHaveURL(/\/files/);
    await ctx.close();
  });

  test("signs out other devices when the password changes", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "pwo");
    const other = await anonymousContext(browser);
    const otherPage = await other.newPage();
    await signInViaForm(otherPage, account.username, account.password);
    await expect(otherPage).toHaveURL(/\/files/);

    const { page } = account;
    await page.goto("/settings?tab=security");
    await page.getByLabel("Current password").fill(account.password);
    await page.getByLabel("New password", { exact: true }).fill("Rotated-Password-77");
    await page.getByLabel("Confirm new password").fill("Rotated-Password-77");
    await expect(page.getByLabel("Sign out of all other devices")).toBeChecked();
    await page.getByRole("button", { name: "Change password" }).click();
    await expectToast(page, "Password changed");

    await otherPage.goto("/files");
    await expect(otherPage).toHaveURL(/\/sign-in/);
    // The device that changed it stays signed in.
    await page.goto("/files");
    await expect(page).toHaveURL(/\/files/);
    await other.close();
    await account.context.close();
  });
});

test.describe("settings: sessions", () => {
  test("lists devices and signs out a single other device", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "sess");
    const other = await anonymousContext(browser);
    const otherPage = await other.newPage();
    await signInViaForm(otherPage, account.username, account.password);
    await expect(otherPage).toHaveURL(/\/files/);

    const { page } = account;
    await page.goto("/settings?tab=security");
    const card = page.locator("div").filter({ has: page.getByText("Active sessions", { exact: true }) }).last();
    await expect(page.getByText("This device", { exact: true })).toBeVisible();
    // Each revoke button is named after its device; the title is the short hint.
    const revokeButtons = page.getByTitle("Sign out this device");
    await expect(revokeButtons).toHaveCount(1);
    await revokeButtons.first().click();
    await expectToast(page, "Device signed out");
    await expect(revokeButtons).toHaveCount(0);
    await expect(card).toBeVisible();

    await otherPage.goto("/files");
    await expect(otherPage).toHaveURL(/\/sign-in/);
    await other.close();
    await account.context.close();
  });

  test("signs out all other devices at once", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "sesa");
    const others = [await anonymousContext(browser), await anonymousContext(browser)];
    const pages = [];
    for (const ctx of others) {
      const p = await ctx.newPage();
      await signInViaForm(p, account.username, account.password);
      await expect(p).toHaveURL(/\/files/);
      pages.push(p);
    }

    const { page } = account;
    await page.goto("/settings?tab=security");
    await expect(page.getByTitle("Sign out this device")).toHaveCount(2);
    await page.getByRole("button", { name: "Sign out others" }).click();
    await expectToast(page, "Signed out of all other devices");
    await expect(page.getByTitle("Sign out this device")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign out others" })).toHaveCount(0);

    for (const p of pages) {
      await p.goto("/files");
      await expect(p).toHaveURL(/\/sign-in/);
    }
    await page.goto("/files");
    await expect(page).toHaveURL(/\/files/);
    await Promise.all(others.map((c) => c.close()));
    await account.context.close();
  });
});

test.describe("settings: profile and avatar", () => {
  test("uploads, shows and removes a profile picture", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "ava");
    const { page } = account;
    await page.goto("/settings?tab=profile");

    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Upload picture" }).click();
    await (await chooser).setFiles({ name: "me.png", mimeType: "image/png", buffer: PNG_1X1 });
    await expectToast(page, "Profile picture updated");

    // The avatar is served by the app for this user.
    const res = await page.request.get(`/api/avatars/${account.id}`);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toMatch(/^image\//);

    await expect(page.getByRole("button", { name: "Change picture" })).toBeVisible();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expectToast(page, "Profile picture removed");
    expect((await page.request.get(`/api/avatars/${account.id}`)).status()).toBe(404);
    await account.context.close();
  });

  test("rejects a file that is not an image", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "avb");
    const { page } = account;
    await page.goto("/settings?tab=profile");
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Upload picture" }).click();
    await (await chooser).setFiles({ name: "me.png", mimeType: "image/png", buffer: Buffer.from("not really a png") });
    await expect(page.locator("[data-sonner-toast][data-type='error']").first()).toBeVisible();
    expect((await page.request.get(`/api/avatars/${account.id}`)).status()).toBe(404);
    await account.context.close();
  });

  test("updates the display name and validates the username", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "prof");
    const { page } = account;
    await page.goto("/settings?tab=profile");
    const save = page.getByRole("button", { name: "Save Changes" });
    await expect(save).toBeDisabled();

    const username = page.locator("input#username");
    await username.fill("x");
    await save.click();
    await expect(page.getByText("Username must be at least 3 characters")).toBeVisible();

    await username.fill(account.username);
    await page.locator("input#name").fill("Renamed Person");
    await save.click();
    await expectToast(page, "Profile updated successfully!");
    await page.reload();
    await expect(page.locator("input#name")).toHaveValue("Renamed Person");
    await account.context.close();
  });

  test("switches the theme", async ({ page }) => {
    await page.goto("/settings?tab=appearance");
    const modes = page.getByRole("radiogroup", { name: "Color mode" });
    await modes.getByRole("radio", { name: "Dark" }).click();
    await expect(modes.getByRole("radio", { name: "Dark" })).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("html")).toHaveClass(/dark/);
    await modes.getByRole("radio", { name: "Light" }).click();
    await expect(page.locator("html")).not.toHaveClass(/dark/);
  });

  test("picks a palette per mode and keeps it after reload", async ({ page }) => {
    await page.goto("/settings?tab=appearance");
    const dark = page.getByRole("radiogroup", { name: "Dark theme" });
    await dark.getByRole("radio", { name: "Midnight" }).click();
    await expect(dark.getByRole("radio", { name: "Midnight" })).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("html")).toHaveAttribute("data-palette-dark", "midnight");

    const light = page.getByRole("radiogroup", { name: "Light theme" });
    await light.getByRole("radio", { name: "Evergreen" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-palette-light", "evergreen");

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-palette-dark", "midnight");
    await expect(page.locator("html")).toHaveAttribute("data-palette-light", "evergreen");

    await light.getByRole("radio", { name: "Classic" }).click();
    await expect(page.locator("html")).not.toHaveAttribute("data-palette-light", /.*/);
  });
});
