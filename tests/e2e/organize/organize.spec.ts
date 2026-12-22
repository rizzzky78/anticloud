import { test, expect } from "../support/fixtures";
import type { Page } from "@playwright/test";
import { apiUpload, expectToast, minimalPdf, uid } from "../support/e2e-helpers";

/** A lowercase alphanumeric token that tags and full-text search accept. */
const token = (prefix: string) => `${prefix}${uid()}`.toLowerCase();

async function addTag(page: Page, value: string) {
  await page.getByRole("button", { name: "Add Tag" }).click();
  await page.getByPlaceholder("Type a tag...").fill(value);
}

test.describe("organize: tags", () => {
  test("adds, autocompletes, filters by and removes tags", async ({ page }) => {
    const tag = token("proj");
    const folder = `/tags-${uid()}`;
    const first = await apiUpload(page.request, test.info(), { name: "tagged-a.txt", folderPath: folder });
    const second = await apiUpload(page.request, test.info(), { name: "tagged-b.txt", folderPath: folder });

    // Create a new tag on the first file.
    await page.goto(`/files/${first.id}`);
    // Scoped to <main>: until React reveals the streamed page, a hidden copy of
    // it sits outside main in a Suspense container (div#S:0).
    await expect(page.getByRole("main").getByText("No tags added yet")).toBeVisible();
    await addTag(page, tag);
    await page.getByRole("option", { name: `Create "#${tag}"` }).click();
    await expectToast(page, `Tag "${tag}" added`);
    await expect(page.getByText(`#${tag}`)).toBeVisible();

    // Invalid characters are refused locally.
    await addTag(page, "bad tag!");
    await page.getByRole("option", { name: /Create/ }).click();
    await expectToast(page, "Tags may only contain letters, numbers, hyphens and underscores");
    await page.keyboard.press("Escape");

    // The second file gets it from the autocomplete suggestions.
    await page.goto(`/files/${second.id}`);
    await addTag(page, tag.slice(0, 6));
    await page.getByRole("option", { name: `#${tag}`, exact: true }).click();
    await expectToast(page, `Tag "${tag}" added`);

    const suggestions = await page.request.get(`/api/tags/autocomplete?q=${tag.slice(0, 6)}`);
    expect(suggestions.status()).toBe(200);
    expect(JSON.stringify(await suggestions.json())).toContain(tag);

    // Filter the search page by the tag.
    await page.goto(`/search?tags=${tag}`);
    await expect(page.getByRole("link", { name: "tagged-a.txt" })).toBeVisible();
    await expect(page.getByRole("link", { name: "tagged-b.txt" })).toBeVisible();

    // Remove it from the second file: the filter now finds only the first.
    await page.goto(`/files/${second.id}`);
    await page.getByRole("button", { name: `Remove tag ${tag}` }).click();
    await expectToast(page, `Tag "${tag}" removed`);
    await page.goto(`/search?tags=${tag}`);
    await expect(page.getByRole("link", { name: "tagged-a.txt" })).toBeVisible();
    await expect(page.getByRole("link", { name: "tagged-b.txt" })).toHaveCount(0);
  });
});

test.describe("organize: mentions", () => {
  test("mentions bob, who is notified, then removes the mention", async ({ page, pageAs, accounts }) => {
    const name = `mention-${uid()}.txt`;
    const { id } = await apiUpload(page.request, test.info(), { name, folderPath: `/mentions-${uid()}` });

    await page.goto(`/files/${id}`);
    await page.getByRole("button", { name: "Add mention" }).click();
    await page.getByPlaceholder("Search user by name/email...").fill(accounts.bob.username);
    await page.getByRole("option", { name: new RegExp(accounts.bob.name) }).click();
    await expectToast(page, `Mentioned ${accounts.bob.name}`);
    await expect(page.getByRole("button", { name: `Remove mention for ${accounts.bob.name}` })).toBeVisible();

    const bob = await pageAs("bob");
    await bob.goto("/notifications");
    const message = `${accounts.alice.name} mentioned you in "${name}".`;
    await expect(bob.getByText(message)).toBeVisible();

    // The header popover lists it too, with an unread badge.
    await bob.getByRole("button", { name: /Notifications, \d+ unread/ }).click();
    await expect(bob.getByRole("dialog").getByText(message)).toBeVisible();
    await bob.keyboard.press("Escape");

    await page.getByRole("button", { name: `Remove mention for ${accounts.bob.name}` }).click();
    await expectToast(page, `Removed mention for ${accounts.bob.name}`);
    await expect(page.getByRole("button", { name: `Remove mention for ${accounts.bob.name}` })).toHaveCount(0);
  });

  test("finds nobody for an unknown name", async ({ page }) => {
    const { id } = await apiUpload(page.request, test.info(), { name: "lonely.txt", folderPath: `/mentions-${uid()}` });
    await page.goto(`/files/${id}`);
    await page.getByRole("button", { name: "Add mention" }).click();
    await page.getByPlaceholder("Search user by name/email...").fill(`nobody${uid()}`);
    await expect(page.getByText("No users found")).toBeVisible();
  });
});

test.describe("organize: notes", () => {
  test("saves a note twice and shows both versions in the history", async ({ page }) => {
    const { id } = await apiUpload(page.request, test.info(), { name: "noted.txt", folderPath: `/notes-${uid()}` });
    await page.goto(`/files/${id}`);
    await page.getByRole("tab", { name: "Notes" }).click();

    const editor = page.getByLabel("File note editor");
    const save = page.locator("#file-note-save-btn");
    await expect(save).toBeDisabled();

    const firstBody = `first draft ${uid()}`;
    await editor.fill(firstBody);
    await expect(page.getByText("Unsaved changes")).toBeVisible();
    await save.click();
    await expectToast(page, "Note saved (v1)");
    await expect(page.getByText("Up to date")).toBeVisible();

    const secondBody = `second draft ${uid()}`;
    await editor.fill(secondBody);
    // Ctrl+S saves as well.
    await editor.press("Control+s");
    await expectToast(page, "Note saved (v2)");

    await page.reload();
    await page.getByRole("tab", { name: "Notes" }).click();
    await expect(page.getByLabel("File note editor")).toHaveValue(secondBody);

    await page.getByRole("button", { name: "Note History" }).click();
    const history = page.getByRole("dialog", { name: "Note Version History" });
    await expect(history.getByText(firstBody)).toBeVisible();
    await expect(history.getByText(secondBody)).toBeVisible();
  });
});

test.describe("organize: search", () => {
  test("finds files by name and by note text, and filters by type", async ({ page }) => {
    const word = token("quokka");
    const folder = `/search-${uid()}`;
    await apiUpload(page.request, test.info(), { name: `${word}-report.txt`, folderPath: folder });
    const pdfName = `${word}-scan.pdf`;
    await apiUpload(page.request, test.info(), { name: pdfName, folderPath: folder, content: minimalPdf(), mimeType: "application/pdf" });

    // A note word that appears in no file name.
    const noteWord = token("wombat");
    const noted = await apiUpload(page.request, test.info(), { name: `plain-${uid()}.txt`, folderPath: folder });
    await page.goto(`/files/${noted.id}`);
    await page.getByRole("tab", { name: "Notes" }).click();
    await page.getByLabel("File note editor").fill(`remember the ${noteWord} meeting`);
    await page.locator("#file-note-save-btn").click();
    await expectToast(page, "Note saved (v1)");

    // Search by name from the search page input.
    await page.goto("/search");
    await page.getByRole("textbox", { name: "Search files" }).fill(word);
    await page.getByRole("textbox", { name: "Search files" }).press("Enter");
    await expect(page).toHaveURL(new RegExp(`q=${word}`));
    await expect(page.getByRole("link", { name: `${word}-report.txt` })).toBeVisible();
    await expect(page.getByRole("link", { name: pdfName })).toBeVisible();

    // Narrow to PDFs.
    await page.goto(`/search?q=${word}&mimeType=application/pdf`);
    await expect(page.getByRole("link", { name: pdfName })).toBeVisible();
    await expect(page.getByRole("link", { name: `${word}-report.txt` })).toHaveCount(0);

    // Full-text: the note body is indexed.
    await page.goto(`/search?q=${noteWord}`);
    await expect(page.getByRole("link", { name: /^plain-/ })).toBeVisible();

    // No match.
    await page.goto(`/search?q=${token("nothing")}`);
    await expect(page.getByRole("heading", { name: "No results" })).toBeVisible();
  });

  test("loads further results while scrolling", async ({ page }) => {
    const word = token("numbat");
    const folder = `/search-${uid()}`;
    // One more than a result page (50); newest first, so the first upload comes last.
    for (let i = 1; i <= 51; i++) {
      await apiUpload(page.request, test.info(), { name: `${word}-${i}.txt`, folderPath: folder });
    }
    const results = page.getByRole("link", { name: new RegExp(`^${word}-\\d+\\.txt$`) });
    const nextPage = page.waitForResponse((r) => r.url().includes("/api/files?view=search"));
    await page.goto(`/search?q=${word}`);
    await expect(results.first()).toBeVisible();
    await results.last().scrollIntoViewIfNeeded();
    expect((await nextPage).status()).toBe(200);
    await expect(results).toHaveCount(51);
    await expect(page.getByRole("link", { name: `${word}-1.txt`, exact: true })).toBeVisible();
  });

  test("never returns another user's private files", async ({ page, pageAs }) => {
    const word = token("secret");
    await apiUpload(page.request, test.info(), { name: `${word}.txt`, folderPath: `/search-${uid()}` });
    const bob = await pageAs("bob");
    await bob.goto(`/search?q=${word}`);
    await expect(bob.getByRole("heading", { name: "No results" })).toBeVisible();
  });

  test("opens results from the header command palette", async ({ page }) => {
    const word = token("palette");
    const { id } = await apiUpload(page.request, test.info(), { name: `${word}.txt`, folderPath: `/search-${uid()}` });
    await page.goto("/files");
    await page.getByRole("button", { name: "Search files" }).click();
    await page.getByRole("dialog").getByRole("combobox").fill(word);
    await page.getByRole("option").filter({ hasText: `${word}.txt` }).filter({ hasNotText: "See all results" }).click();
    await expect(page).toHaveURL(new RegExp(`/files/${id}`));
  });
});
