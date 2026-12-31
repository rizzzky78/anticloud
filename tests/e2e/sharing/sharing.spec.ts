import { test, expect } from "../support/fixtures";
import type { Page } from "@playwright/test";
import {
  anonymousContext,
  apiUpload,
  appGet,
  expectToast,
  uid,
} from "../support/e2e-helpers";

/** Opens the Sharing tab of a file detail page. */
async function openSharing(page: Page, fileId: string) {
  await page.goto(`/files/${fileId}`);
  await page.getByRole("tab", { name: "Sharing" }).click();
}

/** Picks a person in the "People" share form. */
async function shareWithPerson(page: Page, username: string, displayName: string, role: "Viewer" | "Editor" | "Manager") {
  await page.getByRole("button", { name: /Search by name, email, or username/ }).click();
  await page.getByPlaceholder("Type name or email...").fill(username);
  await page.getByRole("option", { name: new RegExp(displayName) }).click();
  const form = page.locator("div").filter({ has: page.getByRole("button", { name: displayName }) }).filter({
    has: page.getByRole("button", { name: "Share", exact: true }),
  }).last();
  if (role !== "Viewer") {
    await form.getByRole("combobox").first().click();
    await page.getByRole("option", { name: role, exact: true }).click();
  }
  await form.getByRole("button", { name: "Share", exact: true }).click();
  await expectToast(page, `Shared with ${displayName}`);
}

/** Creates a link from the "Links" (or "Requests") panel and returns its URL. */
async function createLink(page: Page, opts: { label: string; password?: string; openLimit?: string } ) {
  await page.getByRole("button", { name: "New link" }).click();
  await page.getByLabel(/Label \(optional\)|What are you asking for/).fill(opts.label);
  if (opts.password) await page.getByLabel("Password (optional)").fill(opts.password);
  if (opts.openLimit) await page.getByLabel("Open limit").fill(opts.openLimit);
  await page.getByRole("button", { name: "Create & copy link" }).click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: /created and copied/ }).first()).toBeVisible();
  const item = page.getByRole("listitem").filter({ hasText: opts.label });
  const url = (await item.locator("p.font-mono").first().textContent())!.trim();
  expect(url).toMatch(/\/s\/[\w-]+$/);
  return { url, path: new URL(url).pathname, item };
}

test.describe("sharing: people", () => {
  test("shares a file with bob as viewer: he can open and download, not manage", async ({ page, pageAs, accounts }) => {
    const name = `view-${uid()}.txt`;
    const content = `for bob ${uid()}`;
    const { id } = await apiUpload(page.request, test.info(), { name, content, folderPath: `/share-${uid()}` });

    const bob = await pageAs("bob");
    await bob.goto(`/files/${id}`);
    await expect(bob.getByText(/not found/i).first()).toBeVisible();

    await openSharing(page, id);
    await shareWithPerson(page, accounts.bob.username, accounts.bob.name, "Viewer");
    await expect(page.getByRole("button", { name: `Revoke access for ${accounts.bob.name}` })).toBeVisible();

    await bob.goto(`/files/${id}`);
    await expect(bob.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(bob.getByText(content)).toBeVisible();
    await expect(bob.getByRole("button", { name: "More file actions" })).toHaveCount(0);
    await expect(bob.getByRole("button", { name: "New version" })).toHaveCount(0);
    const dl = await appGet(bob, `/api/files/${id}?download=1`);
    expect(dl.status).toBe(200);
    expect(dl.text()).toBe(content);

    // It appears on bob's "Shared with me" list, and he was notified.
    await bob.goto("/shared");
    await expect(bob.getByRole("link", { name })).toBeVisible();
    await bob.goto("/notifications");
    await expect(bob.getByText(new RegExp(name)).first()).toBeVisible();

    // Revoke: bob loses access.
    await page.getByRole("button", { name: `Revoke access for ${accounts.bob.name}` }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: /revoke/i }).click();
    await expectToast(page, `Revoked access for ${accounts.bob.name}`);
    await bob.goto(`/files/${id}`);
    await expect(bob.getByText(/not found/i).first()).toBeVisible();
  });

  test("an editor can upload a new version but cannot manage the file", async ({ page, pageAs, accounts }) => {
    const name = `edit-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, content: "v1", folderPath: `/share-${uid()}` });
    await openSharing(page, id);
    await shareWithPerson(page, accounts.bob.username, accounts.bob.name, "Editor");

    const bob = await pageAs("bob");
    await bob.goto(`/files/${id}`);
    await expect(bob.getByRole("button", { name: "More file actions" })).toHaveCount(0);
    await bob.getByRole("button", { name: "New version" }).click();
    const dialog = bob.getByRole("dialog", { name: "Upload a new version" });
    const v2 = `edited by bob ${uid()}`;
    await dialog.locator('input[type="file"]').setInputFiles({ name: "v2.txt", mimeType: "text/plain", buffer: Buffer.from(v2) });
    await dialog.getByRole("button", { name: "Replace content" }).click();
    await expectToast(bob, "File content replaced successfully");

    const res = await appGet(page, `/api/files/${id}`);
    expect(res.text()).toBe(v2);
  });
});

test.describe("sharing: groups", () => {
  test.describe.configure({ mode: "serial" });

  test("an admin creates a group with bob; alice shares a file to it", async ({ page, pageAs, accounts }) => {
    const groupName = `team-${uid()}`;
    const admin = await pageAs("admin");
    await admin.goto("/groups");
    await admin.getByRole("button", { name: "New" }).click();
    const dialog = admin.getByRole("dialog", { name: "New group" });
    await dialog.getByLabel("Name").fill(groupName);
    await dialog.getByRole("button", { name: /create|save/i }).click();
    await expectToast(admin, `Group "${groupName}" created`);

    await admin.getByLabel("Search people to add").fill(accounts.bob.username);
    await admin.getByRole("option", { name: new RegExp(accounts.bob.name) }).or(
      admin.getByRole("button", { name: new RegExp(accounts.bob.name) }),
    ).first().click();
    await expectToast(admin, `${accounts.bob.name} added`);

    // Regular members cannot create groups.
    await page.goto("/groups");
    await expect(page.getByRole("button", { name: "New" })).toHaveCount(0);

    const name = `group-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, folderPath: `/share-${uid()}` });
    await openSharing(page, id);
    const groups = page.locator("div.space-y-3").filter({ has: page.getByRole("heading", { name: "Groups" }) });
    await groups.getByRole("combobox").first().click();
    await page.getByRole("option", { name: new RegExp(groupName) }).click();
    await groups.getByRole("button", { name: "Share" }).click();
    await expectToast(page, "Group access updated");
    await expect(groups.getByRole("button", { name: `Stop sharing with ${groupName}` })).toBeVisible();

    const bob = await pageAs("bob");
    await bob.goto(`/files/${id}`);
    await expect(bob.getByRole("heading", { level: 1, name })).toBeVisible();

    await groups.getByRole("button", { name: `Stop sharing with ${groupName}` }).click();
    await expectToast(page, `Stopped sharing with ${groupName}`);
    await bob.goto(`/files/${id}`);
    await expect(bob.getByText(/not found/i).first()).toBeVisible();
  });
});

test.describe("sharing: folders", () => {
  test("shares a folder with bob, who sees every file inside", async ({ page, pageAs, accounts }) => {
    const folder = `/team-${uid()}`;
    const { id } = await apiUpload(page.request, test.info(), { name: "inside-shared.txt", folderPath: folder });
    await page.goto(`/files?folderPath=${encodeURIComponent(folder)}`);
    await page.getByRole("button", { name: "Share folder" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("This folder is not shared yet.")).toBeVisible();
    await dialog.getByPlaceholder("Name, email or username").fill(accounts.bob.username);
    await page.getByRole("option", { name: new RegExp(accounts.bob.name) }).or(
      dialog.getByRole("button", { name: new RegExp(accounts.bob.name) }),
    ).first().click();
    await dialog.getByRole("button", { name: "Share", exact: true }).click();
    await expectToast(page, `Shared with ${accounts.bob.name}`);
    await expect(dialog.getByRole("button", { name: `Stop sharing with ${accounts.bob.name}` })).toBeVisible();

    const bob = await pageAs("bob");
    await bob.goto(`/files/${id}`);
    await expect(bob.getByRole("heading", { level: 1, name: "inside-shared.txt" })).toBeVisible();

    await dialog.getByRole("button", { name: `Stop sharing with ${accounts.bob.name}` }).click();
    await expectToast(page, `Stopped sharing with ${accounts.bob.name}`);
    await bob.goto(`/files/${id}`);
    await expect(bob.getByText(/not found/i).first()).toBeVisible();
  });
});

test.describe("sharing: links", () => {
  test("a password link opens for anonymous visitors only with the password, logs activity and can be revoked", async ({ page, browser }) => {
    const name = `link-${uid()}.txt`;
    const content = `linked content ${uid()}`;
    const { id } = await apiUpload(page.request, test.info(), { name, content, folderPath: `/links-${uid()}` });
    await openSharing(page, id);
    await page.getByRole("tab", { name: "Links" }).click();
    const label = `vendor-${uid()}`;
    const { path, item } = await createLink(page, { label, password: "linkpass1" });
    await expect(item.getByText("Password")).toBeVisible();

    // QR code.
    await item.getByRole("button", { name: "Show QR code" }).click();
    const qr = page.getByRole("dialog", { name: "Scan to open" });
    await expect(qr.getByRole("img").first()).toBeVisible();
    await page.keyboard.press("Escape");

    const visitor = await anonymousContext(browser);
    const anon = await visitor.newPage();
    await anon.goto(path);
    await expect(anon.getByText(name)).toBeVisible();
    await anon.getByLabel("This link is password protected").fill("wrong-pass");
    await anon.getByRole("button", { name: "Open" }).click();
    await expect(anon.getByRole("alert")).toBeVisible();
    await anon.getByLabel("This link is password protected").fill("linkpass1");
    await anon.getByRole("button", { name: "Open" }).click();
    await expect(anon.locator(`iframe[title="${name}"]`)).toBeVisible();

    // The owner sees the visit in the link's activity.
    await page.reload();
    await page.getByRole("tab", { name: "Sharing" }).click();
    await page.getByRole("tab", { name: "Links" }).click();
    const row = page.getByRole("listitem").filter({ hasText: label });
    await row.getByRole("button", { name: "More link actions" }).click();
    await page.getByRole("menuitem", { name: "Activity" }).click();
    await expect(row.getByText("Opened").first()).toBeVisible();

    // Revoke.
    await row.getByRole("button", { name: "More link actions" }).click();
    await page.getByRole("menuitem", { name: "Revoke" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: /revoke/i }).click();
    await expectToast(page, "Link revoked");
    await expect(row.getByText("Revoked")).toBeVisible();

    await anon.goto(path);
    await expect(anon.getByText("Link revoked")).toBeVisible();
    await visitor.close();
  });

  test("a link with an open limit is used up after one visit", async ({ page, browser }) => {
    const name = `once-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, folderPath: `/links-${uid()}` });
    await openSharing(page, id);
    await page.getByRole("tab", { name: "Links" }).click();
    const { path } = await createLink(page, { label: `once-${uid()}`, openLimit: "1" });

    const first = await anonymousContext(browser);
    const p1 = await first.newPage();
    await p1.goto(path);
    await expect(p1.getByText("This link can be opened 1 more time")).toBeVisible();
    await p1.getByRole("button", { name: "Open" }).click();
    await expect(p1.locator(`iframe[title="${name}"]`)).toBeVisible();

    const second = await anonymousContext(browser);
    const p2 = await second.newPage();
    await p2.goto(path);
    await expect(p2.getByText("Link used up")).toBeVisible();
    await first.close();
    await second.close();
  });

  test("an unknown token shows link-not-found", async ({ browser }) => {
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await page.goto(`/s/${uid()}${uid()}`);
    await expect(page.getByText("Link not found")).toBeVisible();
    await ctx.close();
  });
});

test.describe("sharing: file requests", () => {
  test("an anonymous visitor uploads into the owner's folder through a request link", async ({ page, browser }) => {
    const folder = `/inbox-${uid()}`;
    await apiUpload(page.request, test.info(), { name: "readme.txt", folderPath: folder });
    await page.goto(`/files?folderPath=${encodeURIComponent(folder)}`);
    await page.getByRole("button", { name: "Share folder" }).click();
    await page.getByRole("dialog").getByRole("tab", { name: "Requests" }).click();
    const label = `contracts-${uid()}`;
    const { path } = await createLink(page, { label });
    await page.keyboard.press("Escape");

    const visitor = await anonymousContext(browser);
    const anon = await visitor.newPage();
    await anon.goto(path);
    await anon.getByLabel("Your name (optional)").fill("Outside Vendor");
    const uploaded = `signed-${uid()}.txt`;
    await anon.locator("#request-files").setInputFiles({
      name: uploaded,
      mimeType: "text/plain",
      buffer: Buffer.from("signed contract"),
    });
    await expect(anon.getByText("Thanks! Your files were delivered.")).toBeVisible();

    // An empty file is refused on the page.
    await anon.locator("#request-files").setInputFiles({ name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) });
    await expect(anon.getByText("The file is empty")).toBeVisible();
    await visitor.close();

    await page.goto(`/files?folderPath=${encodeURIComponent(folder)}`);
    await expect(page.getByRole("link", { name: uploaded })).toBeVisible();
  });
});

test.describe("sharing: public files", () => {
  test("public files are listed on /public and viewable without an account", async ({ page, browser }) => {
    const name = `public-${uid()}.txt`;
    const content = `everyone can read ${uid()}`;
    const folder = `pub-${uid()}`;
    const { id } = await apiUpload(page.request, test.info(), { name, content, visibility: "PUBLIC", folderPath: `/${folder}` });
    const priv = await apiUpload(page.request, test.info(), { name: `private-${uid()}.txt`, folderPath: `/pub-${uid()}` });

    const ctx = await anonymousContext(browser);
    const anon = await ctx.newPage();
    await anon.goto("/public");
    await expect(anon.getByRole("heading", { name: "Public files" })).toBeVisible();
    await anon.getByRole("link", { name: folder }).click();
    await expect(anon).toHaveURL(new RegExp(`/public\\?folderPath=%2F${folder}`));
    await expect(anon.getByRole("link", { name })).toHaveAttribute("href", `/public/${id}`);
    await anon.getByRole("link", { name }).dblclick();
    await expect(anon.getByRole("dialog", { name })).toBeVisible();
    await anon.goto(`/public/${id}`);
    await expect(anon.getByText(name).first()).toBeVisible();
    const res = await appGet(anon, `/api/files/${id}?download=1`);
    expect(res.text()).toBe(content);

    // A private file is a 404 for visitors, and its link redirects to the public viewer.
    await anon.goto(`/files/${priv.id}`);
    await expect(anon).toHaveURL(new RegExp(`/public/${priv.id}`));
    await expect(anon.getByText(/not found/i).first()).toBeVisible();

    // Anonymous /files/<id> of a public file lands on the public viewer.
    await anon.goto(`/files/${id}`);
    await expect(anon).toHaveURL(new RegExp(`/public/${id}`));
    await expect(anon.getByText(name).first()).toBeVisible();
    await ctx.close();
  });

  test("a password-protected public file needs the unlock form", async ({ page, browser, pageAs }) => {
    const name = `locked-${uid()}.txt`;
    const content = `behind a password ${uid()}`;
    const { id } = await apiUpload(page.request, test.info(), {
      name,
      content,
      visibility: "PUBLIC",
      password: "pa55w0rd",
      folderPath: `/pub-${uid()}`,
    });

    const ctx = await anonymousContext(browser);
    const anon = await ctx.newPage();
    await anon.goto(`/public/${id}`);
    await expect(anon.getByLabel("This file is password protected")).toBeVisible();
    // Locked until unlocked, even for a same-origin request from the app.
    expect((await appGet(anon, `/api/files/${id}`)).status).toBe(404);

    await anon.getByLabel("This file is password protected").fill("nope");
    await anon.getByRole("button", { name: "Unlock" }).click();
    await expect(anon.locator("p.text-destructive")).toBeVisible();

    await anon.getByLabel("This file is password protected").fill("pa55w0rd");
    await anon.getByRole("button", { name: "Unlock" }).click();
    await expect(anon.getByLabel("This file is password protected")).toHaveCount(0);
    expect((await appGet(anon, `/api/files/${id}`)).text()).toBe(content);
    await ctx.close();

    // Signed-in non-owners unlock too; the owner never has to.
    const bob = await pageAs("bob");
    await bob.goto(`/files/${id}`);
    await expect(bob.getByLabel("This file is password protected")).toBeVisible();
    await page.goto(`/files/${id}`);
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  });
});
