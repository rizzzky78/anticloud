import { test, expect, storageStateFor } from "../support/fixtures";
import type { Page } from "@playwright/test";
import {
  PASSWORD,
  anonymousContext,
  apiUpload,
  apiUploadRaw,
  expectToast,
  signInViaForm,
  uid,
} from "../support/e2e-helpers";

async function createUserViaConsole(page: Page, role: "Admin" | "Viewer" | "Guest" = "Viewer") {
  const username = `adm_${uid()}`;
  const name = `Console ${username}`;
  await page.goto("/admin/users");
  await page.getByRole("button", { name: "Add user" }).click();
  const dialog = page.getByRole("dialog", { name: "Add user" });
  await dialog.getByLabel("Full name").fill(name);
  await dialog.getByLabel("Email").fill(`${username}@example.test`);
  await dialog.getByLabel("Username (optional)").fill(username);
  await dialog.getByLabel("Initial password").fill(PASSWORD);
  if (role !== "Viewer") {
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: role, exact: true }).click();
  }
  await dialog.getByRole("button", { name: "Create account" }).click();
  await expectToast(page, `Account created for ${name}`);
  return { username, name };
}

async function findUserRow(page: Page, query: string) {
  await page.goto("/admin/users");
  // By role, not label: until React reveals the streamed page, a hidden copy
  // sits in its Suspense container (div#S:0), and getByLabel matches both.
  await page.getByRole("textbox", { name: "Search users" }).fill(query);
  return page.getByRole("row").filter({ hasText: query });
}

test.describe("admin: access control", () => {
  test("a regular member cannot open any admin page", async ({ page }) => {
    for (const path of ["/admin/users", "/admin/audit", "/admin/jobs", "/admin/recycle-bin"]) {
      await page.goto(path);
      await expect(page.getByText(/not found/i).first(), path).toBeVisible();
    }
    await page.goto("/files");
    await expect(page.getByText("Admin", { exact: true })).toHaveCount(0);
  });
});

test.describe("admin: users console", () => {
  test.use({ storageState: storageStateFor("admin") });

  test("creates an account that can sign in, and rejects a weak password", async ({ page, browser }) => {
    await page.goto("/admin/users");
    await page.getByRole("button", { name: "Add user" }).click();
    const dialog = page.getByRole("dialog", { name: "Add user" });
    await dialog.getByLabel("Full name").fill("Weak Password");
    await dialog.getByLabel("Email").fill(`weak_${uid()}@example.test`);
    await dialog.getByLabel("Initial password").fill("short");
    await expect(dialog.getByRole("button", { name: "Create account" })).toBeDisabled();
    await page.keyboard.press("Escape");

    const { username } = await createUserViaConsole(page);
    const ctx = await anonymousContext(browser);
    const p = await ctx.newPage();
    await signInViaForm(p, username, PASSWORD);
    await expect(p).toHaveURL(/\/files/);
    await ctx.close();
  });

  test("disables an account so it cannot sign in, then enables it again", async ({ page, browser }) => {
    const { username, name } = await createUserViaConsole(page);

    // Signed in elsewhere before being disabled.
    const before = await anonymousContext(browser);
    const live = await before.newPage();
    await signInViaForm(live, username, PASSWORD);
    await expect(live).toHaveURL(/\/files/);

    const row = await findUserRow(page, username);
    await row.getByRole("button", { name: `Account actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Disable account" }).click();
    const dialog = page.getByRole("dialog", { name: `Disable ${name}?` });
    await dialog.getByLabel("Reason (optional)").fill("e2e check");
    await dialog.getByRole("button", { name: "Disable account" }).click();
    await expectToast(page, `${name} was disabled`);

    // The existing session is gone and new sign-ins are refused.
    await live.goto("/files");
    await expect(live).toHaveURL(/\/sign-in/);
    const ctx = await anonymousContext(browser);
    const p = await ctx.newPage();
    await signInViaForm(p, username, PASSWORD);
    await expect(p.getByRole("alert").filter({ hasText: "This account has been disabled. Contact an administrator." })).toBeVisible();
    await expect(p).toHaveURL(/\/sign-in/);

    const row2 = await findUserRow(page, username);
    await row2.getByRole("button", { name: `Account actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Enable account" }).click();
    await expectToast(page, `${name} can sign in again`);

    await signInViaForm(p, username, PASSWORD);
    await expect(p).toHaveURL(/\/files/);
    await ctx.close();
    await before.close();
  });

  test("changes a user's role after confirmation", async ({ page, browser }) => {
    const { username, name } = await createUserViaConsole(page);
    const row = await findUserRow(page, username);
    await row.getByRole("combobox", { name: `Role for ${name}` }).click();
    await page.getByRole("option", { name: "Admin", exact: true }).click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm.getByText("Confirm Role Change")).toBeVisible();
    await confirm.getByRole("button", { name: "Confirm Change" }).click();
    await expectToast(page, `Successfully updated ${name}'s role to ADMIN`);

    // The promoted user now reaches the admin console.
    const ctx = await anonymousContext(browser);
    const p = await ctx.newPage();
    await signInViaForm(p, username, PASSWORD);
    await expect(p).toHaveURL(/\/files/);
    await p.goto("/admin/users");
    await expect(p.getByRole("button", { name: "Add user" })).toBeVisible();
    await ctx.close();
  });

  test("sets a storage quota that blocks larger uploads", async ({ page, browser }) => {
    const { username, name } = await createUserViaConsole(page);
    const row = await findUserRow(page, username);
    await row.getByRole("button", { name: `Set storage quota for ${name}` }).first().click();
    const dialog = page.getByRole("dialog", { name: "Storage quota" });
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "Custom limit" }).click();
    await dialog.getByLabel("Limit (MB)").fill("0");
    await dialog.getByRole("button", { name: /save/i }).click();
    await expectToast(page, "Enter a quota of at least 1 MB");
    await dialog.getByLabel("Limit (MB)").fill("1");
    await dialog.getByRole("button", { name: /save/i }).click();
    await expectToast(page, `Quota updated for ${name}`);

    const ctx = await anonymousContext(browser);
    const p = await ctx.newPage();
    await signInViaForm(p, username, PASSWORD);
    await expect(p).toHaveURL(/\/files/);
    const info = test.info();
    await apiUpload(p.request, info, { name: "fits.bin", content: Buffer.alloc(512 * 1024, 1), mimeType: "application/octet-stream" });
    const over = await apiUploadRaw(p.request, info, {
      name: "too-big.bin",
      content: Buffer.alloc(700 * 1024, 2),
      mimeType: "application/octet-stream",
    });
    expect(over.status()).toBe(400);
    expect((await over.json()).message).toMatch(/^Storage quota exceeded/);
    await p.goto("/storage");
    await expect(p.getByText(/of 1 MB/).first()).toBeVisible();
    await ctx.close();
  });
});

test.describe("admin: audit, jobs, recycle bin", () => {
  test.use({ storageState: storageStateFor("admin") });

  test("filters the audit log by actor and action", async ({ page, accounts }) => {
    await createUserViaConsole(page);
    await page.goto("/admin/audit");
    // The admin is the actor of the account creation.
    await page.getByLabel("Actor").fill(accounts.admin.username);
    await page.getByLabel("Action type").click();
    await page.getByRole("option", { name: "user.create", exact: true }).click();
    await page.getByRole("button", { name: /search|apply/i }).last().click();
    await expect(page.getByRole("row").filter({ hasText: /user\.create/i }).first()).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: /auth\.sign_in/i })).toHaveCount(0);

    // A filter with no match.
    await page.getByLabel("Target ID").fill(`no-such-${uid()}`);
    await page.getByRole("button", { name: /search|apply/i }).last().click();
    await expect(page.getByText("No audit logs found")).toBeVisible();

    await page.getByRole("button", { name: /clear/i }).first().click();
    await expectToast(page, "Filters cleared");
  });

  test("lists background jobs and finds one by type", async ({ page }) => {
    // A compression job by the admin guarantees at least one entry.
    const { id } = await apiUpload(page.request, test.info(), {
      name: `job-${uid()}.txt`,
      content: "x".repeat(4000),
      folderPath: `/admin-${uid()}`,
    });
    await page.goto(`/files/${id}`);
    await page.getByRole("button", { name: "Compress File" }).click();
    await expectToast(page, "Compression job enqueued!");

    await page.goto("/admin/jobs");
    await page.getByLabel("Search jobs").fill("COMPRESSION");
    await expect(page.getByRole("cell", { name: /compression/i }).first()).toBeVisible();
    await page.getByLabel("Search jobs").fill(`nothing-${uid()}`);
    await expect(page.getByRole("cell", { name: /compression/i })).toHaveCount(0);
  });

  test("restores a member's deleted file from the admin recycle bin", async ({ page, pageAs, accounts }) => {
    const alice = await pageAs("alice");
    const name = `admin-bin-${uid()}.txt`;
    const folder = `/admin-bin-${uid()}`;
    await apiUpload(alice.request, test.info(), { name, folderPath: folder });
    await alice.goto(`/files?folderPath=${encodeURIComponent(folder)}`);
    await alice.getByRole("button", { name: `Actions for ${name}` }).click();
    await alice.getByRole("menuitem", { name: "Delete" }).click();
    await alice.getByRole("alertdialog").getByRole("button", { name: "Move to Recycle Bin" }).click();
    await expectToast(alice, "File moved to recycle bin");

    await page.goto("/admin/recycle-bin");
    await page.getByLabel(/^(Search|Filter loaded) deleted files$/).fill(name);
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText(accounts.alice.name);
    await row.getByRole("button", { name: `Restore ${name}` }).click();
    await expectToast(page, `Successfully restored "${name}"`);

    await alice.reload();
    await expect(alice.getByRole("link", { name, exact: true })).toBeVisible();
  });

  test("shows system-wide storage to admins", async ({ page }) => {
    await page.goto("/storage");
    await expect(page.getByRole("heading", { name: "System" })).toBeVisible();
    await expect(page.getByText("Top users by storage")).toBeVisible();
  });
});
