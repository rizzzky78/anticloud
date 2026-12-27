import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { test, expect } from "../support/fixtures";
import { apiUpload, appGet, expectToast, uid } from "../support/e2e-helpers";

// Jobs run on the real background worker started by global-setup.ts.
test.describe("jobs: compression", () => {
  test("compresses a file through the worker and links the derived gzip", async ({ page }) => {
    test.setTimeout(120_000);
    const content = `compress me `.repeat(500) + uid();
    const name = `big-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, content, folderPath: `/jobs-${uid()}` });

    await page.goto(`/files/${id}`);
    await page.getByRole("button", { name: "Compress File" }).click();
    await expectToast(page, "Compression job enqueued!");

    await page.getByRole("button", { name: /^Tasks console/ }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("File Compression")).toBeVisible();
    const view = drawer.getByRole("link", { name: "View Compressed File" });
    await expect(view).toBeVisible({ timeout: 60_000 });
    await view.click();

    await expect(page).not.toHaveURL(new RegExp(`/files/${id}$`));
    await expect(page.getByText("This file type is already compressed, so a gzip copy would not be smaller.").or(page.getByRole("heading", { level: 1 }))).toBeVisible();
    const derivedId = page.url().split("/files/")[1];
    const gz = await appGet(page, `/api/files/${derivedId}?download=1`);
    expect(gz.status).toBe(200);
    expect(gunzipSync(gz.body).toString()).toBe(content);

    // The original lists it as a derived version.
    await page.goto(`/files/${id}`);
    await expect(page.getByText("Derived Versions").first()).toBeVisible();
  });

  test("offers no compression for an already-compressed type", async ({ page }) => {
    const { id } = await apiUpload(page.request, test.info(), {
      name: `already-${uid()}.zip`,
      content: Buffer.from("PK\u0003\u0004 not much of a zip"),
      mimeType: "application/zip",
      folderPath: `/jobs-${uid()}`,
    });
    await page.goto(`/files/${id}`);
    await expect(page.getByText(/This file type is already compressed/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Compress File" })).toHaveCount(0);
  });
});

test.describe("jobs: bulk download", () => {
  test("streams a small selection as a ZIP straight away", async ({ page }) => {
    const folder = `/zip-${uid()}`;
    await apiUpload(page.request, test.info(), { name: "z1.txt", folderPath: folder });
    await apiUpload(page.request, test.info(), { name: "z2.txt", folderPath: folder });
    await page.goto(`/files?folderPath=${encodeURIComponent(folder)}`);
    await page.getByLabel("Select all loaded files in this section").check();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download selected files" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("archive.zip");
    const bytes = readFileSync((await file.path())!);
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    await expectToast(page, "Download ready");
  });

  test("queues a large selection as a worker job and offers the ZIP in the tasks console", async ({ page }) => {
    test.setTimeout(180_000);
    const folder = `/bulk-${uid()}`;
    const count = 51; // above the 50-file synchronous limit
    for (let i = 0; i < count; i++) {
      await apiUpload(page.request, test.info(), { name: `f${String(i).padStart(2, "0")}.txt`, folderPath: folder });
    }
    await page.goto(`/files?folderPath=${encodeURIComponent(folder)}&pageSize=100`);
    await page.getByLabel("Select all loaded files in this section").check();
    await page.getByRole("button", { name: "Download selected files" }).click();
    await expectToast(page, "Download job enqueued!");

    await page.getByRole("button", { name: /^Tasks console/ }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("Bulk Download Archive")).toBeVisible();
    const zipLink = drawer.getByRole("link", { name: "Download ZIP" });
    await expect(zipLink).toBeVisible({ timeout: 120_000 });
    const res = await appGet(page, (await zipLink.getAttribute("href"))!);
    expect(res.status).toBe(200);
    expect(res.body.subarray(0, 2).toString()).toBe("PK");

    await drawer.getByRole("button", { name: "Close tasks console" }).click();
    await expect(drawer).toBeHidden();
  });

  test("the job download is private to its owner", async ({ page, pageAs }) => {
    test.setTimeout(180_000);
    const folder = `/bulk-${uid()}`;
    for (let i = 0; i < 51; i++) {
      await apiUpload(page.request, test.info(), { name: `p${i}.txt`, folderPath: folder });
    }
    await page.goto(`/files?folderPath=${encodeURIComponent(folder)}&pageSize=100`);
    await page.getByLabel("Select all loaded files in this section").check();
    await page.getByRole("button", { name: "Download selected files" }).click();
    await page.getByRole("button", { name: /^Tasks console/ }).click();
    const zipLink = page.getByRole("dialog").getByRole("link", { name: "Download ZIP" });
    await expect(zipLink).toBeVisible({ timeout: 120_000 });
    const href = (await zipLink.getAttribute("href"))!;

    const bob = await pageAs("bob");
    // Even from inside the app (a same-origin request), bob cannot fetch it.
    const res = await appGet(bob, href);
    expect(res.status).toBe(404);
  });
});

test.describe("notifications", () => {
  test("bob reads a share notification in the popover and on the page, then marks all read", async ({ page, pageAs, accounts }) => {
    const name = `notify-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, folderPath: `/notify-${uid()}` });
    await page.goto(`/files/${id}`);
    await page.getByRole("tab", { name: "Sharing" }).click();
    await page.getByRole("button", { name: /Search by name, email, or username/ }).click();
    await page.getByPlaceholder("Type name or email...").fill(accounts.bob.username);
    await page.getByRole("option", { name: new RegExp(accounts.bob.name) }).click();
    await page.getByRole("button", { name: "Share", exact: true }).first().click();
    await expectToast(page, `Shared with ${accounts.bob.name}`);

    const bob = await pageAs("bob");
    await bob.goto("/files");
    const bell = bob.getByRole("button", { name: /Notifications, \d+ unread/ });
    await expect(bell).toBeVisible();
    await bell.click();
    const popover = bob.getByRole("dialog");
    await expect(popover.getByText(new RegExp(name)).first()).toBeVisible();
    await popover.getByRole("link", { name: "View all notifications" }).click();

    await expect(bob).toHaveURL(/\/notifications/);
    await expect(bob.getByText(new RegExp(name)).first()).toBeVisible();
    await bob.getByRole("button", { name: "Mark all read" }).click();
    await expectToast(bob, "All notifications marked as read");
    await expect(bob.getByRole("button", { name: "Mark all read" })).toHaveCount(0);
    // The header bell keeps its own count until the next load (it is not told
    // about "Mark all read" on this page).
    await bob.reload();
    await expect(bob.getByRole("button", { name: /^Notifications$/ })).toBeVisible();

    // Clicking a notification opens its file.
    await bob.getByRole("button", { name: new RegExp(name) }).first().click();
    await expect(bob).toHaveURL(new RegExp(`/files/${id}`));
  });
});
