import { test, expect } from "../support/fixtures";

test.describe("sign-in", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("redirects anonymous visitors to /sign-in", async ({ page }) => {
    await page.goto("/files");
    await expect(page).toHaveURL(/\/sign-in/);
  });

  test("rejects a wrong password", async ({ page, accounts }) => {
    await page.goto("/sign-in");
    await page.getByLabel("Email or Username").fill(accounts.alice.username);
    await page.getByLabel("Password").fill("definitely-not-the-password");
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page).toHaveURL(/\/sign-in/);
  });

  test("signs in with username and lands on /files", async ({ page, accounts }) => {
    await page.goto("/sign-in");
    await page.getByLabel("Email or Username").fill(accounts.alice.username);
    await page.getByLabel("Password").fill(accounts.alice.password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page).toHaveURL(/\/files/);
  });
});

test.describe("signed-in session", () => {
  test("opens the file browser as alice", async ({ page }) => {
    await page.goto("/files");
    await expect(page).toHaveURL(/\/files/);
  });
});
