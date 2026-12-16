import { test as setup, expect } from "@playwright/test";
import type { Role } from "@prisma/client";
import { createUser } from "../helpers/users";
import { resetState } from "../helpers/reset";
import { saveAccounts, storageStateFor, type AccountKey, type SeededAccount } from "./support/accounts";

/**
 * Seeds the e2e accounts and signs each one in THROUGH THE UI once, saving the
 * browser storage state for specs (`test.use({ storageState })`).
 *   admin  SUPERADMIN
 *   alice  VIEWER (regular member)
 *   bob    VIEWER (second member, for sharing flows)
 */
const ACCOUNTS: Record<AccountKey, Role> = { admin: "SUPERADMIN", alice: "VIEWER", bob: "VIEWER" };

setup("seed accounts and sign in", async ({ browser }) => {
  await resetState();
  const seeded = {} as Record<AccountKey, SeededAccount>;

  for (const [key, role] of Object.entries(ACCOUNTS) as [AccountKey, Role][]) {
    const user = await createUser({ role, username: `e2e_${key}`, name: `E2E ${key}` });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto("/sign-in");
    await page.getByLabel("Email or Username").fill(user.username);
    await page.getByLabel("Password", { exact: true }).fill(user.password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page).toHaveURL(/\/files/);
    await context.storageState({ path: storageStateFor(key) });
    await context.close();
    seeded[key] = {
      id: user.id,
      username: user.username,
      email: user.email,
      name: user.name,
      password: user.password,
      role,
      storageState: storageStateFor(key),
    };
  }
  saveAccounts(seeded);
});
