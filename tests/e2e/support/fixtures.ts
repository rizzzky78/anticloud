import { test as base, expect, type Page, type BrowserContext } from "@playwright/test";
import { loadAccounts, storageStateFor, type AccountKey, type SeededAccount } from "./accounts";

/**
 * Fixtures:
 *   accounts          the seeded admin / alice / bob credentials
 *   pageAs(key)       a fresh signed-in page for another account (multi-user flows)
 *
 * Default `page` is signed in as alice; override per file with
 * `test.use({ storageState: storageStateFor("admin") })`.
 */
type Fixtures = {
  accounts: Record<AccountKey, SeededAccount>;
  pageAs: (key: AccountKey) => Promise<Page>;
};

export const test = base.extend<Fixtures>({
  storageState: async ({}, use) => use(storageStateFor("alice")),
  accounts: async ({}, use) => use(loadAccounts()),
  pageAs: async ({ browser }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async (key) => {
      const ctx = await browser.newContext({ storageState: storageStateFor(key) });
      contexts.push(ctx);
      return ctx.newPage();
    });
    await Promise.all(contexts.map((c) => c.close()));
  },
});

export { expect, storageStateFor };
