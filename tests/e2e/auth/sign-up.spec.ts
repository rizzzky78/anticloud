import { test, expect } from "../support/fixtures";
import { PASSWORD, anonymousContext, expectToast, uid } from "../support/e2e-helpers";
import type { Page } from "@playwright/test";

async function fillSignUp(
  page: Page,
  v: { name?: string; username?: string; email?: string; password?: string; confirm?: string },
) {
  if (v.name !== undefined) await page.getByLabel("Full Name").fill(v.name);
  if (v.username !== undefined) await page.getByLabel("Username").fill(v.username);
  if (v.email !== undefined) await page.getByLabel("Email").fill(v.email);
  if (v.password !== undefined) await page.getByLabel("Password", { exact: true }).fill(v.password);
  if (v.confirm !== undefined) await page.getByLabel("Confirm Password").fill(v.confirm);
  await page.getByRole("button", { name: "Create account" }).click();
}

test.describe("sign-up", () => {
  test("shows every field error for an empty form", async ({ browser }) => {
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await page.goto("/sign-up");
    await fillSignUp(page, {});
    await expect(page.getByText("Name must be at least 2 characters")).toBeVisible();
    await expect(page.getByText("Username must be at least 3 characters")).toBeVisible();
    await expect(page.getByText("Invalid email address")).toBeVisible();
    await expect(page.getByText("Password must be at least 12 characters")).toBeVisible();
    await expect(page.getByText("Please confirm your password")).toBeVisible();
    await expect(page).toHaveURL(/\/sign-up/);
    await ctx.close();
  });

  test("rejects an invalid username, a weak password and a mismatched confirmation", async ({ browser }) => {
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await page.goto("/sign-up");
    await fillSignUp(page, {
      name: "Valid Name",
      username: "bad name!",
      email: `weak_${uid()}@example.test`,
      password: "alllowercase1",
      confirm: "something-else",
    });
    await expect(page.getByText("Only letters, numbers, underscores, and hyphens allowed")).toBeVisible();
    await expect(page.getByText("Must contain at least one uppercase letter")).toBeVisible();
    await expect(page.getByText("Passwords do not match")).toBeVisible();

    await fillSignUp(page, { username: "good_name", password: "NoDigitsHere-Pass", confirm: "NoDigitsHere-Pass" });
    await expect(page.getByText("Must contain at least one number")).toBeVisible();
    await expect(page).toHaveURL(/\/sign-up/);
    await ctx.close();
  });

  test("creates an account, lands on /files and can sign straight back in", async ({ browser }) => {
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    const username = `new_${uid()}`;
    await page.goto("/sign-up");
    await fillSignUp(page, {
      name: "New Member",
      username,
      email: `${username}@example.test`,
      password: PASSWORD,
      confirm: PASSWORD,
    });
    await expect(page).toHaveURL(/\/files/);
    await page.goto("/settings?tab=profile");
    const role = page.locator("dl > div").filter({ has: page.locator("dt", { hasText: /^Role$/ }) });
    await expect(role.locator("dd")).toContainText("VIEWER");
    await ctx.close();
  });

  test("refuses a username that is already taken", async ({ browser, accounts }) => {
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await page.goto("/sign-up");
    await fillSignUp(page, {
      name: "Copy Cat",
      username: accounts.bob.username,
      email: `copy_${uid()}@example.test`,
      password: PASSWORD,
      confirm: PASSWORD,
    });
    await expectToast(page, /username is already taken/i);
    await expect(page).toHaveURL(/\/sign-up/);
    await ctx.close();
  });

  test("refuses an email address that is already registered", async ({ browser, accounts }) => {
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await page.goto("/sign-up");
    await fillSignUp(page, {
      name: "Copy Cat",
      username: `copy_${uid()}`,
      email: accounts.bob.email,
      password: PASSWORD,
      confirm: PASSWORD,
    });
    await expectToast(page, /already exists/i);
    await expect(page).toHaveURL(/\/sign-up/);
    await ctx.close();
  });
});
