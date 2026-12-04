import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test, expect } from "../support/fixtures";
import {
  PNG_1X1,
  apiUpload,
  expectToast,
  minimalPdf,
  silentWav,
  uid,
} from "../support/e2e-helpers";

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

test.describe("files: preview", () => {
  test("renders text content inline", async ({ page }) => {
    const content = `plain text body ${uid()}`;
    const { id } = await apiUpload(page.request, test.info(), { name: "notes.txt", content, folderPath: `/pv-${uid()}` });
    await page.goto(`/files/${id}`);
    await expect(page.getByText(content)).toBeVisible();
  });

  test("renders an image in the viewer with zoom controls", async ({ page }) => {
    const { id } = await apiUpload(page.request, test.info(), {
      name: "pixel.png",
      content: PNG_1X1,
      mimeType: "image/png",
      folderPath: `/pv-${uid()}`,
    });
    await page.goto(`/files/${id}`);
    const img = page.getByRole("img", { name: "pixel.png" });
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    await page.getByRole("button", { name: "Zoom in" }).click();
    await page.getByRole("button", { name: "Reset view" }).click();
  });

  test("embeds a PDF in a preview frame", async ({ page }) => {
    const { id } = await apiUpload(page.request, test.info(), {
      name: "doc.pdf",
      content: minimalPdf(),
      mimeType: "application/pdf",
      folderPath: `/pv-${uid()}`,
    });
    await page.goto(`/files/${id}`);
    const frame = page.locator('iframe[title="PDF Preview"]');
    await expect(frame).toHaveAttribute("src", new RegExp(`/api/files/${id}`));
    const res = await page.request.get(`/api/files/${id}`);
    expect(res.headers()["content-type"]).toBe("application/pdf");
  });

  test("plays audio through the media player", async ({ page }) => {
    const { id } = await apiUpload(page.request, test.info(), {
      name: "beep.wav",
      content: silentWav(),
      mimeType: "audio/wav",
      folderPath: `/pv-${uid()}`,
    });
    await page.goto(`/files/${id}`);
    const audio = page.locator(`audio[src="/api/files/${id}"]`);
    await expect(audio).toHaveCount(1);
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.readyState)).toBeGreaterThan(0);
  });

  test("offers no preview for binary types", async ({ page }) => {
    const { id } = await apiUpload(page.request, test.info(), {
      name: "blob.bin",
      content: Buffer.from([0, 1, 2, 3]),
      mimeType: "application/octet-stream",
      folderPath: `/pv-${uid()}`,
    });
    await page.goto(`/files/${id}`);
    await expect(page.getByText("No Preview Available")).toBeVisible();
  });
});

test.describe("files: download and integrity", () => {
  test("downloads the exact bytes and shows the matching SHA-256", async ({ page }) => {
    const content = `download me ${uid()}`;
    const name = `dl-${uid()}.txt`;
    const { id, sha256: serverSha } = await apiUpload(page.request, test.info(), {
      name,
      content,
      folderPath: `/dl-${uid()}`,
    });
    expect(serverSha).toBe(sha256(content));

    await page.goto(`/files/${id}`);
    const download = page.waitForEvent("download");
    await page.getByRole("link", { name: "Download" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(name);
    expect(readFileSync((await file.path())!, "utf8")).toBe(content);

    await expect(page.getByText(sha256(content))).toBeVisible();
  });

  test("lists identical files next to the checksum", async ({ page }) => {
    const content = `twin ${uid()}`;
    const folder = `/twin-${uid()}`;
    await apiUpload(page.request, test.info(), { name: "first.txt", content, folderPath: folder });
    const { id, duplicates } = await apiUpload(page.request, test.info(), { name: "second.txt", content, folderPath: folder });
    expect(duplicates.map((d) => d.displayName)).toContain("first.txt");

    await page.goto(`/files/${id}`);
    await expect(page.getByText("Identical files (1)")).toBeVisible();
    await expect(page.getByText("first.txt")).toBeVisible();
  });

  test("returns 404 for a file id that does not exist", async ({ page }) => {
    await page.goto("/files/00000000-0000-0000-0000-000000000000");
    await expect(page.getByText(/not found/i).first()).toBeVisible();
  });
});

test.describe("files: versions", () => {
  test("replaces the content, then restores and downloads the previous version", async ({ page }) => {
    const v1 = `version one ${uid()}`;
    const v2 = `version two ${uid()}`;
    const name = `ver-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, content: v1, folderPath: `/ver-${uid()}` });

    await page.goto(`/files/${id}`);
    await page.getByRole("tab", { name: "Versions" }).click();
    await expect(page.getByText("No previous versions")).toBeVisible();

    await page.getByRole("button", { name: "More file actions" }).click();
    await page.getByRole("menuitem", { name: "Replace Binary" }).click();
    const dialog = page.getByRole("dialog", { name: "Replace File Binary" });
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "new.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(v2),
    });
    await expect(dialog.getByText("new.txt")).toBeVisible();
    // Opened from a closing dropdown, the dialog occasionally drops the very
    // first click; retry only while the upload has not started (the button
    // reads "Uploading..." once it has, and the dialog closes on success).
    const replaced = page.locator("[data-sonner-toast]").filter({ hasText: "File content replaced successfully" });
    await expect(async () => {
      const button = dialog.getByRole("button", { name: "Replace Binary" });
      if (await button.isVisible()) await button.click();
      await expect(replaced.first()).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 30_000 });

    await page.reload();
    await page.getByRole("tab", { name: "Overview" }).click();
    await expect(page.getByText(v2)).toBeVisible();
    await expect(page.getByText(sha256(v2))).toBeVisible();

    await page.getByRole("tab", { name: "Versions" }).click();
    await expect(page.getByText("Version 2")).toBeVisible();
    await expect(page.getByText("Version 1", { exact: true })).toBeVisible();

    // The old content is downloadable from the history.
    const old = await page.request.get(
      (await page.getByRole("link", { name: "Download version 1" }).getAttribute("href"))!,
    );
    expect(old.status()).toBe(200);
    expect(await old.text()).toBe(v1);

    await page.getByRole("button", { name: "Restore version 1" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: /restore/i }).click();
    await expectToast(page, "Restored version 1");

    await page.reload();
    await expect(page.getByText(v1)).toBeVisible();
    // Restoring keeps v2 in the history as well.
    await page.getByRole("tab", { name: "Versions" }).click();
    await expect(page.getByRole("link", { name: "Download version 2" })).toBeVisible();
  });
});

test.describe("files: visibility", () => {
  test("makes a private file public from the row menu", async ({ page, browser }) => {
    const folder = `/vis-${uid()}`;
    const name = `vis-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, folderPath: folder });
    await page.goto(`/files?folderPath=${encodeURIComponent(folder)}`);
    await page.getByRole("button", { name: `Actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Visibility" }).click();
    const dialog = page.getByRole("dialog", { name: "File Access & Visibility" });
    await dialog.getByLabel("Visibility").click();
    await page.getByRole("option", { name: /^Public/ }).click();
    await dialog.getByRole("button", { name: "Save Settings" }).click();
    await expectToast(page, "File visibility updated");

    const anon = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const res = await anon.request.get(`/api/files/${id}`);
    expect(res.status()).toBe(200);
    await anon.close();
  });
});
