import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "../support/fixtures";
import type { Locator, Page } from "@playwright/test";
import { apiUpload, uid } from "../support/e2e-helpers";

/**
 * In-app previews of real documents, built by tests/e2e/fixtures/build-fixtures.ts:
 * a genuine OOXML .docx rendered by docx-preview in the browser, and Markdown
 * whose images are embedded in the file as data: URIs. Both run the real
 * renderers under the production CSP; nothing is stubbed.
 */

const FIXTURES = join(process.cwd(), "tests", "e2e", "fixtures");
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Must match DOCX_IMAGE / MD_IMAGES in build-fixtures.ts. */
const DOCX_IMAGE = { width: 48, height: 24 };
const MD_PNG = { width: 20, height: 10 };
const MD_SVG = { width: 30, height: 15 };

/** Fails the test if the page ever opens an alert/confirm (e.g. a javascript: URL or onerror ran). */
function forbidDialogs(page: Page) {
  const opened: string[] = [];
  page.on("dialog", async (d) => {
    opened.push(`${d.type()}: ${d.message()}`);
    await d.dismiss();
  });
  return opened;
}

/** The image finished loading and decoded to the expected intrinsic size. */
async function expectDecoded(img: Locator, size: { width: number; height: number }) {
  await expect(img).toBeVisible();
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => (el.complete ? [el.naturalWidth, el.naturalHeight] : null)))
    .toEqual([size.width, size.height]);
}

async function upload(page: Page, file: string, name: string, mimeType: string) {
  const folder = `/docs-${uid()}`;
  const uploaded = await apiUpload(page.request, test.info(), {
    name,
    mimeType,
    content: readFileSync(join(FIXTURES, file)),
    folderPath: folder,
  });
  return { ...uploaded, folder };
}

test.describe("files: document previews (real fixtures)", () => {
  test("renders a Word document with its table, embedded image and safe links", async ({ page }) => {
    const dialogs = forbidDialogs(page);
    const { id } = await upload(page, "report.docx", "report.docx", DOCX_MIME);

    // The bytes are fetched once, same-origin, from the app's own endpoint.
    const bytes = page.waitForResponse((r) => r.url().endsWith(`/api/files/${id}?v=1`) && r.request().method() === "GET");
    await page.goto(`/files/${id}`);
    expect((await bytes).status()).toBe(200);

    const doc = page.locator("section.docx");
    await expect(doc).toBeVisible();
    await expect(doc.getByText("Quarterly report")).toBeVisible();
    await expect(doc.getByText("Revenue grew in every region this quarter.")).toBeVisible();

    // The table keeps its rows and cells.
    const table = doc.locator("table");
    await expect(table.locator("tr")).toHaveCount(3);
    await expect(table.locator("tr").nth(1)).toContainText("North");
    await expect(table.locator("tr").nth(1)).toContainText("1,200");

    // The drawing is inlined as a data: URL (useBase64URL) and actually decodes.
    const image = doc.locator("img");
    await expect(image).toHaveCount(1);
    await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expectDecoded(image, DOCX_IMAGE);

    // External links open in an isolated tab; the javascript: link is defused.
    const external = doc.getByRole("link", { name: "Full results" });
    await expect(external).toHaveAttribute("href", "https://example.com/q3");
    await expect(external).toHaveAttribute("target", "_blank");
    await expect(external).toHaveAttribute("rel", "noopener noreferrer nofollow");
    const unsafe = doc.locator("a", { hasText: "Unsafe link" });
    await expect(unsafe).toHaveCount(1);
    await expect(unsafe).not.toHaveAttribute("href");
    await unsafe.click();
    expect(dialogs).toEqual([]);
    await expect(page).toHaveURL(new RegExp(`/files/${id}$`));
  });

  test("renders the same document in the slide viewer from a listing", async ({ page }) => {
    const { id, folder } = await upload(page, "report.docx", "report.docx", DOCX_MIME);
    await page.goto(`/files?folderPath=${encodeURIComponent(folder)}`);
    await page.getByRole("link", { name: "report.docx", exact: true }).dblclick();

    const viewer = page.getByRole("dialog", { name: "report.docx" });
    await expect(page).toHaveURL(new RegExp(`[?&]preview=${id}`));
    await expect(viewer.getByText(/^1 of 1 · /)).toBeVisible();
    const doc = viewer.locator("section.docx");
    await expect(doc.getByText("Quarterly report")).toBeVisible();
    await expectDecoded(doc.locator("img"), DOCX_IMAGE);
    await expect(viewer.getByRole("link", { name: "Open in new tab" })).toHaveAttribute("href", `/view/${id}`);
  });

  test("renders Markdown with images embedded as data: URIs, refusing unsafe sources", async ({ page }) => {
    const dialogs = forbidDialogs(page);
    const name = "embedded-images.md";
    const { id } = await upload(page, name, name, "text/markdown");
    await page.goto(`/files/${id}`);

    const article = page.locator("article.markdown-preview");
    await expect(article.getByRole("heading", { level: 1, name: "Field notes" })).toBeVisible();

    // Inline PNG and reference-style SVG embeds both load and decode.
    await expectDecoded(article.getByRole("img", { name: "Blue swatch" }), MD_PNG);
    await expect(article.getByRole("img", { name: "Blue swatch" })).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expectDecoded(article.getByRole("img", { name: "Green swatch" }), MD_SVG);
    await expect(article.getByRole("img", { name: "Green swatch" })).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/);
    await expect(article.getByRole("table")).toContainText("Green");

    // Raw HTML <img> keeps its embedded source but loses the event handler.
    const raw = article.getByRole("img", { name: "Raw HTML swatch" });
    await expectDecoded(raw, MD_PNG);
    await expect(raw).not.toHaveAttribute("onerror");

    // Relative and javascript: sources never become <img>; their alt text is shown instead.
    await expect(article.locator("img")).toHaveCount(3);
    await expect(article.getByText("Relative diagram", { exact: true })).toBeVisible();
    await expect(article.getByText("Script image", { exact: true })).toBeVisible();

    // The Source view shows the file byte-for-byte, data URIs included.
    await page.getByRole("radio", { name: "Source" }).click();
    const source = readFileSync(join(FIXTURES, name), "utf8");
    await expect(page.locator("pre").filter({ hasText: "# Field notes" })).toHaveText(source.trimEnd(), { useInnerText: false });
    expect(dialogs).toEqual([]);
  });
});
