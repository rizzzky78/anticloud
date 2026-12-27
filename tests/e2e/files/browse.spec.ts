import { test, expect } from "../support/fixtures";
import type { Page } from "@playwright/test";
import { apiUpload, appGet, expectToast, openRowMenu, uid } from "../support/e2e-helpers";

/** Every test works inside its own folder so listings never mix. */
function folderOf(prefix: string) {
  return `/${prefix}-${uid()}`;
}

async function openFolder(page: Page, folder: string, query = "") {
  await page.goto(`/files?folderPath=${encodeURIComponent(folder)}${query}`);
}

const fileLink = (page: Page, name: string) => page.getByRole("link", { name, exact: true });

test.describe("files: upload dialog", () => {
  test("uploads several files at once into the current folder", async ({ page }) => {
    const folder = folderOf("multi");
    // Create the folder first so the dialog opens on it.
    await apiUpload(page.request, test.info(), { name: "seed.txt", folderPath: folder });
    await openFolder(page, folder);

    await page.getByRole("button", { name: "Upload File" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Upload Files" });
    // The destination picker opens on the current folder and confirms it is writable.
    await expect(dialog.getByRole("combobox", { name: /Destination folder/ })).toContainText(folder);
    await dialog.locator('input[type="file"]').first().setInputFiles([
      { name: "one.txt", mimeType: "text/plain", buffer: Buffer.from(`one ${uid()}`) },
      { name: "two.md", mimeType: "text/markdown", buffer: Buffer.from(`# two ${uid()}`) },
    ]);
    await expect(dialog.getByText("Selected (2 files)")).toBeVisible();
    await dialog.getByRole("button", { name: "Start Uploading" }).click();

    // Uploads continue in the background tray; the dialog closes at once.
    await expect(dialog).toBeHidden();
    await expectToast(page, "Uploading 2 files in the background");
    const tray = page.getByRole("region", { name: "Uploads" });
    await expectToast(page, "2 files uploaded");
    await expect(tray.getByRole("heading", { name: "2 uploads complete" })).toBeVisible();
    await expect(tray.getByText(`Uploaded to ${folder}`)).toHaveCount(2);

    // The listing refreshes by itself once the queue drains.
    await expect(fileLink(page, "one.txt")).toBeVisible();
    await expect(fileLink(page, "two.md")).toBeVisible();
    await tray.getByRole("button", { name: "Close uploads" }).click();
    await expect(tray).toBeHidden();
  });

  test("uploads a public, password-protected file that expires", async ({ page, pageAs }) => {
    const folder = folderOf("opts");
    await apiUpload(page.request, test.info(), { name: "seed.txt", folderPath: folder });
    await openFolder(page, folder);
    const name = `secret-${uid()}.txt`;

    await page.getByRole("button", { name: "Upload File" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Upload Files" });
    await dialog.getByLabel("Visibility").click();
    await page.getByRole("option", { name: "Public" }).click();
    await dialog.getByLabel("Access Password (optional)").fill("ab");
    await dialog.getByLabel("Auto Expiration (TTL)").click();
    await page.getByRole("option", { name: "7 days" }).click();
    await dialog.locator('input[type="file"]').first().setInputFiles({
      name,
      mimeType: "text/plain",
      buffer: Buffer.from("top secret"),
    });

    // Password must be 4-128 characters.
    await dialog.getByRole("button", { name: "Start Uploading" }).click();
    await expectToast(page, "Password must be 4-128 characters, or leave it empty.");

    await dialog.getByLabel("Access Password (optional)").fill("s3cret");
    await dialog.getByRole("button", { name: "Start Uploading" }).click();
    await expect(dialog).toBeHidden();
    await expectToast(page, "1 file uploaded");

    const row = page.getByRole("row").filter({ has: fileLink(page, name) });
    await expect(row.getByText("Public", { exact: true }).first()).toBeVisible();
    await expect(row.getByTitle("Password protected")).toBeVisible();

    /** The password holds for everyone but the owner and managers. */
    const id = (await fileLink(page, name).getAttribute("href"))!.split("/").pop()!;
    const bob = await pageAs("bob");
    await bob.goto(`/files/${id}`);
    await expect(bob.locator('input[type="password"]')).toBeVisible();
    const refused = await appGet(bob, `/api/files/${id}`);
    expect(refused.status).toBe(404);
    expect(refused.body.toString()).not.toContain("top secret");

    // A double-click opens the full-screen viewer: the owner reads the file without the
    // password, and the folder's other file is one slide away.
    await fileLink(page, name).dblclick();
    const viewer = page.getByRole("dialog", { name });
    await expect(viewer.getByText("top secret")).toBeVisible();
    await expect(viewer.getByText("1 of 2", { exact: false })).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Next: seed.txt" })).toBeVisible();
    await viewer.getByRole("link", { name: "Details", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(page.getByText(/Expires: \d/)).toBeVisible();
  });

  test("rejects a custom expiry without a date", async ({ page }) => {
    await page.goto("/files");
    await page.getByRole("button", { name: "Upload File" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Upload Files" });
    await dialog.getByLabel("Auto Expiration (TTL)").click();
    await page.getByRole("option", { name: "Custom date…" }).click();
    await dialog.locator('input[type="file"]').first().setInputFiles({
      name: "x.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("x"),
    });
    await dialog.getByRole("button", { name: "Start Uploading" }).click();
    await expectToast(page, "Pick a future expiration date, or choose “Never expires”.");
  });

  test("warns when the uploaded content duplicates an existing file", async ({ page }) => {
    const folder = folderOf("dup");
    const content = `identical bytes ${uid()}`;
    await apiUpload(page.request, test.info(), { name: "original.txt", folderPath: folder, content });
    await openFolder(page, folder);

    await page.getByRole("button", { name: "Upload File" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Upload Files" });
    await dialog.locator('input[type="file"]').first().setInputFiles({
      name: "copy.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(content),
    });
    await dialog.getByRole("button", { name: "Start Uploading" }).click();
    await expectToast(page, `"copy.txt" is identical to "original.txt" in ${folder}.`);
  });
});

test.describe("files: listing", () => {
  test("sorts by name and size, and loads further pages by cursor", async ({ page }) => {
    const folder = folderOf("sort");
    await apiUpload(page.request, test.info(), { name: "b-medium.txt", folderPath: folder, content: "x".repeat(200) });
    await apiUpload(page.request, test.info(), { name: "a-large.txt", folderPath: folder, content: "x".repeat(900) });
    await apiUpload(page.request, test.info(), { name: "c-small.txt", folderPath: folder, content: "x".repeat(10) });

    const names = async () =>
      (await page.locator("tbody tr a[href^='/files/']").allTextContents()).map((t) => t.trim());

    await openFolder(page, folder, "&sort=name&dir=asc");
    await expect.poll(names).toEqual(["a-large.txt", "b-medium.txt", "c-small.txt"]);
    await openFolder(page, folder, "&sort=name&dir=desc");
    await expect.poll(names).toEqual(["c-small.txt", "b-medium.txt", "a-large.txt"]);
    await openFolder(page, folder, "&sort=size&dir=desc");
    await expect.poll(names).toEqual(["a-large.txt", "b-medium.txt", "c-small.txt"]);

    // The sort control drives the same URL.
    await openFolder(page, folder);
    await page.getByRole("combobox", { name: "Sort files" }).click();
    await page.getByRole("option").filter({ hasText: /name/i }).first().click();
    await expect(page).toHaveURL(/sort=name/);

    // Two per page: the server renders the first page, infinite scroll fetches
    // the rest with the keyset cursor, keeping the sort order across pages.
    const nextPage = page.waitForResponse(
      (r) => r.url().includes("/api/files?") && r.url().includes("cursor=") && r.request().method() === "GET",
    );
    await openFolder(page, folder, "&sort=name&dir=asc&pageSize=2");
    const res = await nextPage;
    expect(res.status()).toBe(200);
    expect(new URL(res.url()).searchParams.get("sort")).toBe("name");
    await expect.poll(names).toEqual(["a-large.txt", "b-medium.txt", "c-small.txt"]);
    await expect(page.getByText("End of list · 3 files")).toBeVisible();
  });

  test("switches between list and grid views", async ({ page }) => {
    const folder = folderOf("grid");
    await apiUpload(page.request, test.info(), { name: "tile.txt", folderPath: folder });
    await openFolder(page, folder);
    await page.getByRole("button", { name: "Grid view" }).click();
    await expect(page.getByRole("button", { name: "Grid view" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("table")).toHaveCount(0);
    await expect(fileLink(page, "tile.txt")).toBeVisible();
    await page.getByRole("button", { name: "List view" }).click();
    await expect(page.locator("table")).toHaveCount(1);
  });

  test("shows an empty folder state", async ({ page }) => {
    const folder = folderOf("empty");
    await openFolder(page, folder);
    await expect(page.getByText(`No files in ${folder.slice(1)}`)).toBeVisible();
  });
});

test.describe("files: rename, move, delete", () => {
  test("renames a file from the row menu", async ({ page }) => {
    const folder = folderOf("ren");
    await apiUpload(page.request, test.info(), { name: "before.txt", folderPath: folder });
    await openFolder(page, folder);
    const menu = await openRowMenu(page, "before.txt");
    await menu.getByRole("menuitem", { name: "Rename" }).click();
    const dialog = page.getByRole("dialog", { name: "Rename File" });
    await dialog.getByLabel("New Name").fill("after.txt");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expectToast(page, "File renamed successfully");
    await expect(fileLink(page, "after.txt")).toBeVisible();
    await expect(fileLink(page, "before.txt")).toHaveCount(0);
  });

  test("moves a file into a new folder", async ({ page }) => {
    const folder = folderOf("mv");
    const target = `${folder}/inbox`;
    await apiUpload(page.request, test.info(), { name: "travel.txt", folderPath: folder });
    await openFolder(page, folder);
    const menu = await openRowMenu(page, "travel.txt");
    await menu.getByRole("menuitem", { name: "Move" }).click();
    const dialog = page.getByRole("dialog", { name: "Move File" });
    await dialog.getByRole("button", { name: "New Folder" }).click();
    await dialog.getByLabel("Custom Folder Path").fill(target);
    await dialog.getByRole("button", { name: "Move" }).click();
    await expectToast(page, `File moved to ${target}`);
    await expect(fileLink(page, "travel.txt")).toHaveCount(0);

    await page.getByRole("link", { name: "inbox" }).click();
    await expect(page).toHaveURL(new RegExp(`folderPath=${encodeURIComponent(target)}`));
    await expect(fileLink(page, "travel.txt")).toBeVisible();
  });

  test("moves a file to the recycle bin, restores it, then deletes it permanently", async ({ page }) => {
    const folder = folderOf("trash");
    const name = `bin-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, folderPath: folder });
    await openFolder(page, folder);

    let menu = await openRowMenu(page, name);
    await menu.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Move to Recycle Bin" }).click();
    await expectToast(page, "File moved to recycle bin");
    await expect(fileLink(page, name)).toHaveCount(0);

    await page.goto("/trash");
    await page.getByLabel(/^(Search|Filter loaded) deleted files$/).fill(name);
    await expect(page.getByTitle(name)).toBeVisible();
    await page.getByRole("button", { name: `Restore ${name}` }).click();
    await expectToast(page, `Restored "${name}"`);

    await openFolder(page, folder);
    await expect(fileLink(page, name)).toBeVisible();

    menu = await openRowMenu(page, name);
    await menu.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Move to Recycle Bin" }).click();
    await expectToast(page, "File moved to recycle bin");

    await page.goto("/trash");
    await page.getByLabel(/^(Search|Filter loaded) deleted files$/).fill(name);
    await page.getByRole("button", { name: `Delete ${name} permanently` }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete permanently" }).click();
    await expectToast(page, `Permanently deleted "${name}"`);
    await expect(page.getByText("No matching deleted files")).toBeVisible();

    // Gone for good: the file and its content no longer exist.
    expect((await appGet(page, `/api/files/${id}`)).status).toBe(404);
  });

  test("bulk-deletes the selected files", async ({ page }) => {
    const folder = folderOf("bulk");
    await apiUpload(page.request, test.info(), { name: "x1.txt", folderPath: folder });
    await apiUpload(page.request, test.info(), { name: "x2.txt", folderPath: folder });
    await openFolder(page, folder);
    await page.getByLabel("Select x1.txt").check();
    await page.getByLabel("Select x2.txt").check();
    await page.getByRole("button", { name: "Move selected files to Recycle Bin" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: /move|delete/i }).last().click();
    await expect(page.getByText(`No files in ${folder.slice(1)}`)).toBeVisible();
  });
});

test.describe("files: folders", () => {
  test("creates, renames and deletes a folder", async ({ page }) => {
    const parent = folderOf("fold");
    await apiUpload(page.request, test.info(), { name: "seed.txt", folderPath: parent });
    await openFolder(page, parent);

    await page.getByRole("button", { name: "New folder" }).click();
    let dialog = page.getByRole("dialog", { name: "New folder" });
    await dialog.getByLabel("Name").fill("reports");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expectToast(page, 'Folder "reports" created');
    // Creating a folder opens it.
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(`${parent}/reports`)));
    await expect(page.getByRole("heading", { level: 1, name: "reports" })).toBeVisible();
    await page.goto(`/files?folderPath=${encodeURIComponent(parent)}`);
    await expect(page.getByRole("link", { name: "reports" })).toBeVisible();
    await page.getByRole("link", { name: "reports" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "reports" })).toBeVisible();

    await page.getByRole("button", { name: "Folder actions" }).click();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    dialog = page.getByRole("dialog", { name: "Rename folder" });
    await dialog.getByLabel("Name").fill("archive");
    await dialog.getByRole("button", { name: "Rename" }).click();
    await expectToast(page, "Folder renamed");
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(`${parent}/archive`)));

    await apiUpload(page.request, test.info(), { name: "inside.txt", folderPath: `${parent}/archive` });
    await page.reload();
    await page.getByRole("button", { name: "Folder actions" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete folder" }).click();
    await expectToast(page, "Folder deleted · 1 file(s) moved to the Recycle Bin");
    await expect(page).toHaveURL(new RegExp(`${encodeURIComponent(parent)}$`));
    await expect(page.getByRole("link", { name: "archive" })).toHaveCount(0);

    // Files inside went to the recycle bin.
    await page.goto("/trash");
    await page.getByLabel(/^(Search|Filter loaded) deleted files$/).fill("inside.txt");
    await expect(page.getByText(`${parent}/archive`)).toBeVisible();
  });
});

test.describe("files: stars and recent", () => {
  test("stars a file, lists it on /starred, and unstars it", async ({ page }) => {
    const name = `star-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, folderPath: folderOf("star") });
    await page.goto(`/files/${id}`);
    await page.getByTitle("Add to Starred").click();
    await expect(page.getByTitle("Remove from Starred")).toHaveAttribute("aria-pressed", "true");
    // The button is disabled while the server action runs.
    await expect(page.getByTitle("Remove from Starred")).toBeEnabled();

    await page.goto("/starred");
    await expect(fileLink(page, name)).toBeVisible();

    await page.goto(`/files/${id}`);
    await page.getByTitle("Remove from Starred").click();
    await expect(page.getByTitle("Add to Starred")).toBeEnabled();
    await page.reload();
    await expect(page.getByTitle("Add to Starred")).toHaveAttribute("aria-pressed", "false");
    await page.goto("/starred");
    await expect(fileLink(page, name)).toHaveCount(0);
  });

  test("lists recently uploaded files on /recent", async ({ page }) => {
    const name = `recent-${uid()}.txt`;
    await apiUpload(page.request, test.info(), { name, folderPath: folderOf("recent") });
    await page.goto("/recent");
    await expect(page.getByRole("heading", { level: 1, name: "Recent" })).toBeVisible();
    await expect(fileLink(page, name)).toBeVisible();
  });
});

test.describe("files: storage", () => {
  test("shows the user's usage on /storage", async ({ page }) => {
    await apiUpload(page.request, test.info(), {
      name: `big-${uid()}.bin`,
      folderPath: folderOf("store"),
      mimeType: "application/octet-stream",
      content: Buffer.alloc(4096, 7),
    });
    await page.goto("/storage");
    await expect(page.getByRole("heading", { level: 1, name: "Storage" })).toBeVisible();
    await expect(page.getByText("Your usage")).toBeVisible();
    await expect(page.getByText("Largest files")).toBeVisible();
    // Regular members do not see system-wide numbers.
    await expect(page.getByRole("heading", { name: "System" })).toHaveCount(0);
  });
});
