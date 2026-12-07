import { test, expect } from "../support/fixtures";
import type { Page } from "@playwright/test";
import {
  anonymousContext,
  expectToast,
  freshAccount,
  signInViaForm,
  stableTotp,
  totp,
} from "../support/e2e-helpers";

/** Types a 6-digit code into the shadcn InputOTP (one hidden input). */
async function typeOtp(page: Page, code: string, scope = page.locator("body")) {
  const input = scope.locator("input[data-input-otp]").first();
  await input.click();
  await input.pressSequentially(code);
}

/** Turns on 2FA from the settings page and returns the TOTP secret. */
async function enableTwoFactor(page: Page, password: string): Promise<{ secret: string; backupCodes: string[] }> {
  await page.goto("/settings?tab=security");
  await page.getByRole("button", { name: "Turn on" }).click();
  const dialog = page.getByRole("dialog", { name: "Set up two-factor authentication" });
  await dialog.getByLabel("Confirm with your password").fill(password);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("img", { name: "Two-factor QR code" })).toBeVisible();
  const keyText = await dialog.getByText(/Can't scan\? Enter this key:/).textContent();
  const secret = keyText!.replace(/.*Enter this key:\s*/, "").trim();
  expect(secret).toMatch(/^[A-Z2-7]+=*$/);

  await typeOtp(page, await stableTotp(secret), dialog);
  await dialog.getByRole("button", { name: "Verify and turn on" }).click();
  await expectToast(page, "Two-factor authentication is on");
  const codes = (await dialog.locator(".font-mono span").allTextContents()).map((c) => c.trim());
  expect(codes.length).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: "Done" }).click();
  return { secret, backupCodes: codes };
}

test.describe("two-factor authentication", () => {
  test("enables 2FA in settings, then requires a TOTP from /two-factor to sign in", async ({ browser }, info) => {
    test.setTimeout(120_000);
    const account = await freshAccount(browser, info, "tfa");
    const { secret } = await enableTwoFactor(account.page, account.password);
    await expect(account.page.getByText("On", { exact: true })).toBeVisible();
    await account.context.close();

    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await signInViaForm(page, account.username, account.password);
    await expect(page).toHaveURL(/\/two-factor/);
    await expect(page.getByRole("heading", { name: "Two-factor check" })).toBeVisible();

    // A wrong code is refused and the user stays on the check.
    const wrong = totp(secret) === "000000" ? "111111" : "000000";
    await typeOtp(page, wrong);
    await expectToast(page, "Invalid code. Try again.");
    await expect(page).toHaveURL(/\/two-factor/);

    // The pending session is not a real session yet.
    const blocked = await ctx.newPage();
    await blocked.goto("/files");
    await expect(blocked).toHaveURL(/\/sign-in/);
    await blocked.close();

    await page.locator("input[data-input-otp]").first().fill("");
    // Next window: a code from a fresh 30 s period.
    await page.waitForTimeout(30_000 - (Date.now() % 30_000) + 500);
    await typeOtp(page, totp(secret));
    await expect(page).toHaveURL(/\/files/);
    await ctx.close();
  });

  test("signs in with a backup code and can turn 2FA off again", async ({ browser }, info) => {
    test.setTimeout(120_000);
    const account = await freshAccount(browser, info, "tfb");
    const { backupCodes } = await enableTwoFactor(account.page, account.password);
    await account.context.close();

    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await signInViaForm(page, account.username, account.password);
    await expect(page).toHaveURL(/\/two-factor/);
    await page.getByRole("button", { name: "Use a backup code instead" }).click();
    await page.getByPlaceholder("xxxxx-xxxxx").fill("not-a-real-code");
    await page.getByRole("button", { name: "Verify" }).click();
    await expectToast(page, "Invalid backup code.");

    await page.getByPlaceholder("xxxxx-xxxxx").fill(backupCodes[0]);
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page).toHaveURL(/\/files/);

    // Turn it off: a wrong password is refused, the right one works.
    await page.goto("/settings?tab=security");
    await page.getByRole("button", { name: "Turn off" }).click();
    const dialog = page.getByRole("dialog", { name: "Turn off two-factor authentication" });
    await dialog.getByLabel("Confirm with your password").fill("Wrong-Password-99");
    await dialog.getByRole("button", { name: "Turn off" }).click();
    await expect(page.locator("[data-sonner-toast][data-type='error']").first()).toBeVisible();
    await dialog.getByLabel("Confirm with your password").fill(account.password);
    await dialog.getByRole("button", { name: "Turn off" }).click();
    await expectToast(page, "Two-factor authentication is off");
    await expect(page.getByRole("button", { name: "Turn on" })).toBeVisible();
    await ctx.close();

    // Without 2FA the password alone signs in again.
    const again = await anonymousContext(browser);
    const p2 = await again.newPage();
    await signInViaForm(p2, account.username, account.password);
    await expect(p2).toHaveURL(/\/files/);
    await again.close();
  });

  test("sends a visitor without a pending sign-in back to /sign-in", async ({ browser }) => {
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await page.goto("/two-factor");
    await typeOtp(page, "123456");
    await expectToast(page, "Your sign-in expired. Please sign in again.");
    await expect(page).toHaveURL(/\/sign-in/);
    await ctx.close();
  });

  test("refuses to start setup with a wrong password", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "tfc");
    const { page } = account;
    await page.goto("/settings?tab=security");
    await page.getByRole("button", { name: "Turn on" }).click();
    const dialog = page.getByRole("dialog", { name: "Set up two-factor authentication" });
    await dialog.getByLabel("Confirm with your password").fill("Wrong-Password-99");
    await dialog.getByRole("button", { name: "Continue" }).click();
    await expect(page.locator("[data-sonner-toast][data-type='error']").first()).toBeVisible();
    await expect(dialog.getByRole("img", { name: "Two-factor QR code" })).toHaveCount(0);
    await account.context.close();
  });
});
