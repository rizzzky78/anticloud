import { test, expect } from "../support/fixtures";
import type { Page } from "@playwright/test";
import { PNG_1X1, apiUpload, uid } from "../support/e2e-helpers";

/**
 * The slide-style viewer over a listing: real previews per file kind, arrow-key
 * navigation, and viewer state kept in `?preview=<id>` (shareable, Back closes).
 */

const MARKDOWN = [
  "# Release notes",
  "",
  "| Area | Status |",
  "| ---- | ------ |",
  "| Viewer | done |",
  "",
  `![embedded](data:image/png;base64,${PNG_1X1.toString("base64")})`,
].join("\n");

async function seedFolder(page: Page) {
  const folder = `/viewer-${uid()}`;
  const md = await apiUpload(page.request, test.info(), {
    name: "a-notes.md",
    folderPath: folder,
    mimeType: "text/markdown",
    content: MARKDOWN,
  });
  const csv = await apiUpload(page.request, test.info(), {
    name: "b-budget.csv",
    folderPath: folder,
    mimeType: "text/csv",
    content: "Item,Cost\nLaptop,1200\nDesk,300\n",
  });
  const bin = await apiUpload(page.request, test.info(), {
    name: "c-archive.bin",
    folderPath: folder,
    mimeType: "application/octet-stream",
    content: Buffer.from([0, 1, 2, 3, 4, 5]),
  });
  await page.goto(`/files?folderPath=${encodeURIComponent(folder)}&sort=name&dir=asc`);
  return { folder, ids: { md: md.id, csv: csv.id, bin: bin.id } };
}

test.describe("files: viewer", () => {
  test("pages through files with the arrow keys, rendering each kind in place", async ({ page }) => {
    const { ids } = await seedFolder(page);
    await page.getByRole("link", { name: "a-notes.md", exact: true }).dblclick();

    // Markdown: rendered (table + embedded data: image), not downloaded.
    let viewer = page.getByRole("dialog", { name: "a-notes.md" });
    await expect(viewer).toBeVisible();
    await expect(viewer.getByText(/^1 of 3 · /)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`[?&]preview=${ids.md}`));
    await expect(viewer.getByRole("heading", { name: "Release notes" })).toBeVisible();
    await expect(viewer.getByRole("cell", { name: "done" })).toBeVisible();
    const img = viewer.getByRole("img", { name: "embedded" });
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(1);
    await expect(viewer.getByRole("button", { name: /^Previous:/ })).toHaveCount(0);

    // → CSV as a table.
    await page.keyboard.press("ArrowRight");
    viewer = page.getByRole("dialog", { name: "b-budget.csv" });
    await expect(viewer.getByText(/^2 of 3 · /)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`[?&]preview=${ids.csv}`));
    await expect(viewer.getByRole("cell", { name: "Laptop" })).toBeVisible();

    // → no preview for arbitrary bytes, but the download still works.
    await page.keyboard.press("ArrowRight");
    viewer = page.getByRole("dialog", { name: "c-archive.bin" });
    await expect(viewer.getByText("No preview available")).toBeVisible();
    await expect(viewer.getByRole("link", { name: "Download" }).first()).toHaveAttribute(
      "href",
      `/api/files/${ids.bin}?download=1`,
    );
    await expect(viewer.getByRole("button", { name: /^Next:/ })).toHaveCount(0);

    // The last file is the end: → does nothing, ← and the button go back.
    await page.keyboard.press("ArrowRight");
    await expect(viewer).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(page.getByRole("dialog", { name: "b-budget.csv" })).toBeVisible();
    await page.getByRole("button", { name: "Previous: a-notes.md" }).click();
    await expect(page.getByRole("dialog", { name: "a-notes.md" })).toBeVisible();
  });

  test("keeps the open file in the URL: shareable, and Back closes the viewer", async ({ page }) => {
    const { ids } = await seedFolder(page);
    const listing = page.url();

    await page.getByRole("link", { name: "b-budget.csv", exact: true }).dblclick();
    await expect(page.getByRole("dialog", { name: "b-budget.csv" })).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("dialog", { name: "c-archive.bin" })).toBeVisible();

    // Moving between files replaces the entry, so one Back returns to the listing.
    await page.goBack();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(page.url()).toBe(listing);

    // A shared link reopens the file; Close strips the param in place.
    await page.goto(`${listing}&preview=${ids.md}`);
    await expect(page.getByRole("dialog", { name: "a-notes.md" })).toBeVisible();
    await page.getByRole("button", { name: "Close viewer" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).not.toHaveURL(/preview=/);
    await expect(page).toHaveURL(/folderPath=/);
  });

  test("selects on click, leaves middle-click to the browser and links to the details page", async ({ page }) => {
    const { ids } = await seedFolder(page);
    const link = page.getByRole("link", { name: "a-notes.md", exact: true });
    await expect(link).toHaveAttribute("href", `/files/${ids.md}`);

    // A click selects the row and Ctrl/Cmd+click toggles it; neither opens anything.
    const row = page.getByRole("row").filter({ has: link });
    await link.click();
    await expect(row).toHaveAttribute("data-state", "selected");
    await link.click({ modifiers: ["ControlOrMeta"] });
    await expect(row).not.toHaveAttribute("data-state", "selected");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).not.toHaveURL(/preview=/);

    const popup = page.context().waitForEvent("page");
    await link.click({ button: "middle" });
    const tab = await popup;
    await expect(tab).toHaveURL(new RegExp(`/files/${ids.md}$`));
    await tab.close();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await link.dblclick();
    const viewer = page.getByRole("dialog", { name: "a-notes.md" });
    await expect(viewer.getByRole("link", { name: "Open in new tab" })).toHaveAttribute("href", `/view/${ids.md}`);
    await viewer.getByRole("link", { name: "Details" }).click();
    await expect(page).toHaveURL(new RegExp(`/files/${ids.md}$`));
  });
});
