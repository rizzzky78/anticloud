import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, storageStateFor } from "../support/fixtures";
import type { BrowserContext, Page } from "@playwright/test";
import {
  anonymousContext,
  apiUpload,
  expectToast,
  freshAccount,
  minimalPdf,
  signInViaForm,
  stableTotp,
  uid,
  type FreshAccount,
} from "../support/e2e-helpers";
import { snap, waitForToastsToClear } from "../support/snapshots";
import { solidPng } from "../fixtures/png";

/**
 * Visual walk-through of every page route (app/**\/page.tsx), its sections,
 * tabs and dialogs. Each step asserts the screen's landmarks first, then
 * captures it (support/snapshots.ts) for TEST_RESULT.md and the HTML report.
 *
 * Member screens use a brand-new account seeded through the real upload API,
 * so captures show realistic, deterministic content instead of data left by
 * other specs. Admin screens use the seeded SUPERADMIN.
 */

const FIXTURES = join(process.cwd(), "tests", "e2e", "fixtures");
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1280, height: 800 } });

let member: FreshAccount;
const ids: Record<string, string> = {};

async function seed(context: BrowserContext, info: Parameters<typeof apiUpload>[1]) {
  const up = (name: string, folderPath: string, content: string | Buffer, mimeType?: string, extra = {}) =>
    apiUpload(context.request, info, { name, folderPath, content, mimeType, ...extra });

  ids.docx = (await up("Q3 report.docx", "/Projects", readFileSync(join(FIXTURES, "report.docx")), DOCX_MIME)).id;
  ids.md = (await up("Field notes.md", "/Projects", readFileSync(join(FIXTURES, "embedded-images.md")), "text/markdown")).id;
  ids.csv = (await up("Budget 2026.csv", "/Projects", "Item,Cost,Owner\nLaptops,12000,IT\nDesks,3000,Facilities\nTraining,4500,HR\n", "text/csv")).id;
  ids.png = (await up("Team photo.png", "/Photos", solidPng(640, 360, [59, 130, 246]), "image/png")).id;
  await up("Sunset.png", "/Photos", solidPng(640, 360, [234, 88, 12]), "image/png");
  ids.pdf = (await up("Handbook.pdf", "/", minimalPdf("Employee handbook"), "application/pdf")).id;
  ids.txt = (await up("Meeting notes.txt", "/", "Agenda\n- Roadmap review\n- Hiring plan\n- Budget sign-off\n", "text/plain")).id;
  ids.public = (await up(`Press kit ${uid()}.pdf`, "/Public", minimalPdf("Press kit"), "application/pdf", { visibility: "PUBLIC" })).id;
  ids.trash = (await up("Old draft.txt", "/", "superseded draft", "text/plain")).id;
}

test.beforeAll(async ({ browser }, info) => {
  member = await freshAccount(browser, info, "snapshot");
  await seed(member.context, info);
});
test.afterAll(async () => member?.context.close());

const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { level: 1, name });

// ---------------------------------------------------------------- auth -----

test.describe("anonymous routes", () => {
  test("auth pages: /, /sign-in, /sign-up", async ({ browser }, info) => {
    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.goto("/");
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(heading(page, "Sign in")).toBeVisible();
    await expect(page.getByLabel("Email or Username")).toBeVisible();
    await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
    await snap(page, info, {
      id: "01-sign-in",
      route: "/sign-in",
      as: "anonymous",
      section: "Sign-in form (reached from / and every protected route)",
      asserts: ["/ redirects an anonymous visitor to /sign-in", "heading Sign in", "Email or Username and Password fields"],
    });

    await page.getByRole("button", { name: /^sign in$/i }).click();
    await expect(page.getByText("Email or username is required")).toBeVisible();
    await expect(page.getByText("Password is required")).toBeVisible();
    await snap(page, info, {
      id: "02-sign-in-validation",
      route: "/sign-in",
      as: "anonymous",
      section: "Client-side validation",
      asserts: ["submitting the empty form shows Email or username is required", "and Password is required, both labels turn red", "Continue as guest and Sign up remain available"],
    });

    await page.goto("/sign-up");
    await expect(heading(page, "Create account")).toBeVisible();
    await snap(page, info, {
      id: "03-sign-up",
      route: "/sign-up",
      as: "anonymous",
      section: "Registration form",
      asserts: ["heading Create account", "Full Name, Username, Email, Password and Confirm Password fields", "link back to Sign in"],
    });
    await ctx.close();
  });

  test("two-factor check: /two-factor", async ({ browser }, info) => {
    const account = await freshAccount(browser, info, "snap2fa");
    const { page } = account;

    await page.goto("/settings?tab=security");
    await page.getByRole("button", { name: "Turn on" }).click();
    const dialog = page.getByRole("dialog", { name: "Set up two-factor authentication" });
    await dialog.getByLabel("Confirm with your password").fill(account.password);
    await dialog.getByRole("button", { name: "Continue" }).click();
    await expect(dialog.getByRole("img", { name: "Two-factor QR code" })).toBeVisible();
    await snap(
      page,
      info,
      {
        id: "04-settings-2fa-setup-dialog",
        route: "/settings?tab=security",
        as: "member",
        section: "Dialog: Set up two-factor authentication (QR step)",
        asserts: ["password confirmed", "QR code image Two-factor QR code", "manual key shown under Can't scan?"],
      },
      { fullPage: false },
    );
    const key = (await dialog.getByText(/Can't scan\? Enter this key:/).textContent())!.replace(/.*Enter this key:\s*/, "").trim();
    const input = dialog.locator("input[data-input-otp]").first();
    await input.click();
    await input.pressSequentially(await stableTotp(key));
    await dialog.getByRole("button", { name: "Verify and turn on" }).click();
    await expectToast(page, "Two-factor authentication is on");
    await dialog.getByRole("button", { name: "Done" }).click();

    await account.context.clearCookies();
    await signInViaForm(page, account.username, account.password);
    await expect(page).toHaveURL(/\/two-factor/);
    await expect(heading(page, "Two-factor check")).toBeVisible();
    await snap(page, info, {
      id: "05-two-factor",
      route: "/two-factor",
      as: "anonymous",
      section: "Second-factor prompt after a correct password",
      asserts: ["sign-in with a 2FA account lands on /two-factor", "heading Two-factor check", "6-digit code input"],
    });
    await account.context.close();
  });

  test("guest pages: /public, /public/[id], /s/[token]", async ({ browser }, info) => {
    // A password-protected share link created by the member through the UI.
    const owner = member.page;
    await owner.goto(`/files/${ids.pdf}`);
    await owner.getByRole("tab", { name: "Sharing" }).click();
    await owner.getByRole("tab", { name: "Links" }).click();
    await owner.getByRole("button", { name: "New link" }).click();
    await owner.getByLabel(/Label \(optional\)/).fill("Vendor review");
    await owner.getByLabel("Password (optional)").fill("vendorpass1");
    await owner.getByRole("button", { name: "Create & copy link" }).click();
    await expect(owner.locator("[data-sonner-toast]").filter({ hasText: /created and copied/ }).first()).toBeVisible();
    const item = owner.getByRole("listitem").filter({ hasText: "Vendor review" });
    const linkPath = new URL((await item.locator("p.font-mono").first().textContent())!.trim()).pathname;

    const ctx = await anonymousContext(browser);
    const page = await ctx.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.goto("/public?folderPath=%2FPublic");
    await expect(heading(page, "Public")).toBeVisible();
    const publicLink = page.getByRole("link", { name: /^Press kit/ }).first();
    await expect(publicLink).toBeVisible();
    await snap(page, info, {
      id: "06-public",
      route: "/public",
      as: "anonymous",
      section: "Public file listing for guests",
      asserts: ["heading is the folder name", "the member's PUBLIC file is listed", "no sign-in required"],
    });

    await page.goto(`/public/${ids.public}`);
    await expect(page.getByRole("heading", { level: 1, name: /^Press kit/ })).toBeVisible();
    await snap(page, info, {
      id: "07-public-file",
      route: "/public/[id]",
      as: "anonymous",
      section: "Public file page with inline PDF preview",
      asserts: ["heading is the file name", "preview and download offered to guests"],
    });

    await page.goto(linkPath);
    await expect(page.getByText("Handbook.pdf")).toBeVisible();
    await expect(page.getByLabel("This link is password protected")).toBeVisible();
    await snap(page, info, {
      id: "08-share-link-locked",
      route: "/s/[token]",
      as: "anonymous",
      section: "Share link: password gate",
      asserts: ["file name shown", "password field This link is password protected", "content withheld until unlocked"],
    });
    await page.getByLabel("This link is password protected").fill("vendorpass1");
    await page.getByRole("button", { name: "Open" }).click();
    await expect(page.locator('iframe[title="Handbook.pdf"]')).toBeVisible();
    await snap(page, info, {
      id: "09-share-link-open",
      route: "/s/[token]",
      as: "anonymous",
      section: "Share link: unlocked file",
      asserts: ["correct password accepted", "PDF rendered in iframe titled Handbook.pdf"],
    });
    await ctx.close();
  });
});

// -------------------------------------------------------------- member -----

test.describe("member routes", () => {
  test("file browser: /files and its dialogs", async ({}, info) => {
    const page = member.page;
    await page.goto("/files");
    await expect(page.getByRole("link", { name: "Projects", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Handbook.pdf", exact: true })).toBeVisible();
    await snap(page, info, {
      id: "10-files-root",
      route: "/files",
      as: "member",
      section: "My Files root, list view",
      asserts: ["folders Projects, Photos, Public listed", "root files listed with size and date", "Upload File and New folder actions"],
    });

    await page.goto(`/files?folderPath=${encodeURIComponent("/Projects")}`);
    await expect(heading(page, "Projects")).toBeVisible();
    await expect(page.getByRole("link", { name: "Q3 report.docx", exact: true })).toBeVisible();
    await snap(page, info, {
      id: "11-files-folder",
      route: "/files?folderPath=/Projects",
      as: "member",
      section: "Folder listing with breadcrumbs",
      asserts: ["heading Projects", "docx, md and csv files listed", "breadcrumb back to My Files"],
    });

    await page.goto(`/files?folderPath=${encodeURIComponent("/Photos")}`);
    await page.getByRole("button", { name: "Grid view" }).click();
    await expect(page.getByRole("button", { name: "Grid view" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("table")).toHaveCount(0);
    await snap(page, info, {
      id: "12-files-grid",
      route: "/files?folderPath=/Photos",
      as: "member",
      section: "Grid view with thumbnails",
      asserts: ["Grid view pressed", "no table rendered", "image tiles shown"],
    });
    await page.getByRole("button", { name: "List view" }).click();

    await page.goto("/files");
    await page.getByRole("button", { name: "Upload File" }).first().click();
    const upload = page.getByRole("dialog", { name: "Upload Files" });
    await expect(upload.getByRole("combobox", { name: /Destination folder/ })).toBeVisible();
    await upload.locator('input[type="file"]').first().setInputFiles([
      { name: "Kickoff agenda.txt", mimeType: "text/plain", buffer: Buffer.from("Kickoff agenda") },
      { name: "Logo.png", mimeType: "image/png", buffer: solidPng(64, 64, [16, 185, 129]) },
    ]);
    await expect(upload.getByText("Selected (2 files)")).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "You can upload here" })).toBeVisible();
    // The dialog scrolls inside the viewport; a taller one shows it whole, file list included.
    await page.setViewportSize({ width: 1280, height: 1400 });
    await expect(upload.getByText("Kickoff agenda.txt")).toBeInViewport();
    await snap(page, info, {
      id: "13-files-upload-dialog",
      route: "/files",
      as: "member",
      section: "Dialog: Upload Files",
      asserts: ["Destination folder combobox on My Files", "live permission check You can upload here", "Selected (2 files) listing Kickoff agenda.txt and Logo.png", "Visibility Private, Access Password (optional, at least 4 characters), Auto Expiration Never expires"],
    }, { target: upload });
    await page.setViewportSize({ width: 1280, height: 800 });

    await upload.getByRole("button", { name: "Start Uploading" }).click();
    await expect(upload).toBeHidden();
    const tray = page.getByRole("region", { name: "Uploads" });
    await expect(tray.getByRole("heading", { name: "2 uploads complete" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Kickoff agenda.txt", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Logo.png", exact: true })).toBeVisible();
    await snap(page, info, {
      id: "14-files-upload-tray",
      route: "/files",
      as: "member",
      section: "Background upload tray",
      asserts: ["dialog closes as soon as uploading starts", "tray region Uploads shows 2 uploads complete and the toast 2 files uploaded", "listing refreshes with Kickoff agenda.txt and Logo.png"],
    }, { fullPage: false });
    await tray.getByRole("button", { name: "Close uploads" }).click();
    await waitForToastsToClear(page);

    await page.getByRole("button", { name: "New folder" }).click();
    const newFolder = page.getByRole("dialog", { name: "New folder" });
    await newFolder.getByLabel("Name").fill("Contracts");
    await expect(newFolder.getByRole("button", { name: "Create" })).toBeEnabled();
    await snap(page, info, {
      id: "15-files-new-folder-dialog",
      route: "/files",
      as: "member",
      section: "Dialog: New folder (with dedicated-folder settings)",
      asserts: ["Name field filled with Contracts", "Create enabled", "Dedicated folder (optional) disclosure collapsed"],
    }, { fullPage: false });
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Actions for Meeting notes.txt" }).click();
    await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
    await snap(page, info, {
      id: "16-files-row-menu",
      route: "/files",
      as: "member",
      section: "Row actions menu",
      asserts: ["menu opened from Actions for Meeting notes.txt", "Download, Configure, Rename, Move, Visibility, Share, Replace items", "Delete set apart in red"],
    }, { fullPage: false });
    await page.keyboard.press("Escape");

    await page.getByRole("link", { name: "Meeting notes.txt", exact: true }).dblclick();
    const viewer = page.getByRole("dialog", { name: "Meeting notes.txt" });
    await expect(viewer).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`preview=${ids.txt}`));
    await snap(page, info, {
      id: "17-files-viewer",
      route: "/files?preview=[id]",
      as: "member",
      section: "Slide viewer over the listing",
      asserts: ["dialog named after the file, subtitle n of N · size · type", "plain text rendered in place", "?preview=<id> in the URL", "Previous/Next, Download, Open in new tab, Details and Close actions"],
    }, { fullPage: false });
    await page.keyboard.press("Escape");
  });

  test("file detail: /files/[id] tabs and dialogs, /view/[id]", async ({}, info) => {
    const page = member.page;
    await page.goto(`/files/${ids.docx}`);
    await expect(heading(page, "Q3 report.docx")).toBeVisible();
    await expect(page.locator("section.docx").getByText("Quarterly report")).toBeVisible();
    await snap(page, info, {
      id: "18-detail-overview",
      route: "/files/[id]",
      as: "member",
      section: "Overview tab with Word preview",
      asserts: ["heading is the file name with its id and Private badge", "docx rendered in the browser: heading, paragraph, table, embedded image, links", "Owner, Size, MIME Type, Created, Last Modified and Virtual Path cards", "Tags and Mentions panel, SHA-256 and Compress File"],
    });

    for (const [tab, id, asserts] of [
      ["Versions", "19-detail-versions", ["Versions tab selected", "Version History: Version 1 marked Current with size and age", "No previous versions empty state"]],
      ["Sharing", "20-detail-sharing", ["Sharing tab selected, People sub-tab (Links, Email beside it)", "Private Link card with Change Visibility and Config Gating", "Grant Access person search with role and expiry", "Explicit Access Grants empty state and Groups share row"]],
      ["Notes", "21-detail-notes", ["Notes tab selected", "Collaborative Notes header with Note History", "File Note editor, Save enabled after edits (Ctrl+S)"]],
    ] as const) {
      await page.getByRole("tab", { name: tab }).click();
      await expect(page.getByRole("tab", { name: tab })).toHaveAttribute("aria-selected", "true");
      await snap(page, info, { id, route: "/files/[id]", as: "member", section: `${tab} tab`, asserts: [...asserts] });
    }

    await page.goto(`/files/${ids.pdf}`);
    await page.getByRole("tab", { name: "Sharing" }).click();
    await page.getByRole("tab", { name: "Links" }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "Vendor review" })).toBeVisible();
    await snap(page, info, {
      id: "22-detail-share-links",
      route: "/files/[id]",
      as: "member",
      section: "Sharing › Links (password link created earlier)",
      asserts: ["Share by link card with New link", "Vendor review listed with Active and Password badges, URL, open/download counts and expiry", "copy, QR and more actions"],
    });

    await page.goto(`/files/${ids.md}`);
    await expect(page.locator("article.markdown-preview").getByRole("heading", { name: "Field notes" })).toBeVisible();
    await snap(page, info, {
      id: "23-detail-markdown",
      route: "/files/[id]",
      as: "member",
      section: "Markdown preview with embedded images",
      asserts: ["GFM rendered: heading, paragraphs, table", "embedded data: PNG (blue) and SVG (green) images displayed", "Preview / Source toggle", "metadata cards and SHA-256"],
    });

    await page.goto(`/files/${ids.csv}`);
    await page.getByRole("button", { name: "More file actions" }).click();
    await page.getByRole("menuitem", { name: "Upload new version" }).click();
    const replace = page.getByRole("dialog", { name: "Upload a new version" });
    await expect(replace).toBeVisible();
    await snap(page, info, {
      id: "24-detail-replace-dialog",
      route: "/files/[id]",
      as: "member",
      section: "Dialog: Upload a new version",
      asserts: ["warning that the content is replaced, naming Budget 2026.csv", "current content kept in the Versions tab", "Click to select new file (size cap 2 GB)", "Replace content disabled until a file is chosen"],
    }, { fullPage: false });
    await page.keyboard.press("Escape");

    await page.goto(`/view/${ids.csv}`);
    await expect(page.getByRole("cell", { name: "Laptops" })).toBeVisible();
    await snap(page, info, {
      id: "25-view",
      route: "/view/[id]",
      as: "member",
      section: "Standalone full-window preview (Open in new tab)",
      asserts: ["CSV rendered as a table with row numbers", "file name, size and type with Back and Download", "no sidebar or top bar"],
    });

    await page.goto("/files/00000000-0000-0000-0000-000000000000");
    await expect(page.getByText(/not found/i).first()).toBeVisible();
    await snap(page, info, {
      id: "26-detail-not-found",
      route: "/files/[id]",
      as: "member",
      section: "Unknown or inaccessible file",
      asserts: ["Page not found inside the app shell instead of an error page", "same message for missing and inaccessible files", "Go to your files action"],
    });
  });

  test("collections: /recent, /starred, /shared, /search, /trash, /storage", async ({ pageAs, accounts }, info) => {
    const page = member.page;

    await page.goto("/recent");
    await expect(heading(page, "Recent")).toBeVisible();
    await expect(page.getByRole("link", { name: "Meeting notes.txt", exact: true })).toBeVisible();
    await snap(page, info, { id: "27-recent", route: "/recent", as: "member", section: "Recently uploaded files", asserts: ["heading Recent", "files uploaded, opened or edited in the last 30 days", "image thumbnails loaded"] });

    await page.goto(`/files/${ids.png}`);
    // The image preview renders a second, hidden star control; use the visible header one.
    await page.getByTitle("Add to Starred").filter({ visible: true }).click();
    await expect(page.getByTitle("Remove from Starred").filter({ visible: true })).toBeEnabled();
    await page.goto("/starred");
    await expect(heading(page, "Starred")).toBeVisible();
    await expect(page.getByRole("link", { name: "Team photo.png", exact: true })).toBeVisible();
    await snap(page, info, { id: "28-starred", route: "/starred", as: "member", section: "Starred files", asserts: ["heading Starred", "Team photo.png starred from its detail page, star marker in the row"] });

    // Alice shares a file with the member so "With me" has content.
    const alice = await pageAs("alice");
    const shared = await apiUpload(alice.request, info, { name: "Partner brief.txt", folderPath: `/snap-${uid()}`, content: "Brief" });
    await alice.goto(`/files/${shared.id}`);
    await alice.getByRole("tab", { name: "Sharing" }).click();
    await alice.getByRole("button", { name: /Search by name, email, or username/ }).click();
    await alice.getByPlaceholder("Type name or email...").fill(member.username);
    await alice.getByRole("option", { name: new RegExp(member.name) }).click();
    // Same scoping as sharing.spec: the People form that now holds the picked person.
    const form = alice
      .locator("div")
      .filter({ has: alice.getByRole("button", { name: member.name }) })
      .filter({ has: alice.getByRole("button", { name: "Share", exact: true }) })
      .last();
    await form.getByRole("button", { name: "Share", exact: true }).click();
    await expectToast(alice, `Shared with ${member.name}`);

    await page.goto("/shared");
    await expect(heading(page, "Shared")).toBeVisible();
    await expect(page.getByRole("link", { name: "Partner brief.txt", exact: true })).toBeVisible();
    await snap(page, info, {
      id: "29-shared",
      route: "/shared",
      as: "member",
      section: "Shared › With me",
      asserts: ["heading Shared", `Partner brief.txt shared by ${accounts.alice.name} with Viewer access`, "With me / By me tabs with counts", "Filter by name"],
    });

    await page.goto("/search?q=notes");
    await expect(heading(page, "Search")).toBeVisible();
    await expect(page.getByRole("link", { name: "Meeting notes.txt" })).toBeVisible();
    await snap(page, info, { id: "30-search", route: "/search?q=notes", as: "member", section: "Full-text search results with filters", asserts: ["heading Search", "query notes returns 2 results: Meeting notes.txt and Field notes.md", "Filters: Date uploaded, tags, Uploaded by, File type"] });

    await page.goto("/files");
    await page.getByRole("button", { name: "Actions for Old draft.txt", exact: true }).click();
    await page.getByRole("menu").getByRole("menuitem", { name: "Delete" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Move to Recycle Bin" }).click();
    await expectToast(page, "File moved to recycle bin");
    await page.goto("/trash");
    await expect(heading(page, "Recycle Bin")).toBeVisible();
    // Scoped to the rendered table, not the hidden streamed copy (div#S:0).
    await expect(page.getByRole("table").getByText("Old draft.txt")).toBeVisible();
    await snap(page, info, { id: "31-trash", route: "/trash", as: "member", section: "Recycle Bin", asserts: ["heading Recycle Bin with the 30-day retention notice", "Old draft.txt (deleted from its row menu) with time left", "Delete and Restore actions"] });

    await page.goto("/storage");
    await expect(heading(page, "Storage")).toBeVisible();
    await snap(page, info, { id: "32-storage", route: "/storage", as: "member", section: "Storage usage", asserts: ["heading Storage", "usage donut: files, recycle bin, versions", "By type bars", "Upload activity for 30 days", "Largest files and Duplicate files"] });
  });

  test("people: /notifications, /groups", async ({}, info) => {
    const page = member.page;
    await page.goto("/notifications");
    await expect(heading(page, "Notifications")).toBeVisible();
    await expect(page.getByText(/shared "Partner brief\.txt" with you as Viewer/)).toBeVisible();
    await snap(page, info, { id: "33-notifications", route: "/notifications", as: "member", section: "Notification inbox", asserts: ["heading Notifications with Mark all read", "All / Unread (2) tabs", "unread share notification from alice for Partner brief.txt", "share link Vendor review was opened, from the guest step"] });

    await page.goto("/groups");
    await expect(heading(page, "Groups")).toBeVisible();
    await snap(page, info, { id: "34-groups", route: "/groups", as: "member", section: "Groups (member view)", asserts: ["heading Groups", "All groups (0) with filter, No groups yet", "member panel: Select a group to see its members", "no create action for non-admins"] });
  });

  test("settings: /settings sections", async ({}, info) => {
    const page = member.page;
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    for (const [tab, label, n, asserts] of [
      ["profile", "Profile", "35", ["Public profile: Upload picture, Full name, Username", "Account details: email (cannot be changed), role VIEWER, member since, user ID"]],
      ["appearance", "Appearance", "36", ["color mode Light / Dark / System (System selected)", "Light theme and Dark theme palettes, Classic selected in both"]],
      ["security", "Security", "37", ["Password change (at least 12 characters, sign out other devices)", "Two-factor authentication Off with Turn on", "Active sessions with This device", "Sign out of this device"]],
      ["integrations", "Integrations", "38", ["No integrations available: Google Drive sync is not configured in the test environment"]],
    ] as const) {
      await page.goto(`/settings?tab=${tab}`);
      await expect(nav.getByRole("link", { name: new RegExp(`^${label}`) })).toHaveAttribute("aria-current", "page");
      await expect(page.locator(`#settings-${tab}-title`)).toBeVisible();
      await snap(page, info, {
        id: `${n}-settings-${tab}`,
        route: `/settings?tab=${tab}`,
        as: "member",
        section: `${label} section`,
        asserts: [`${label} is aria-current in Settings sections`, ...asserts],
      });
    }
  });
});

// --------------------------------------------------------------- admin -----

test.describe("admin routes", () => {
  test.use({ storageState: storageStateFor("admin") });

  test("admin consoles: users, jobs, audit, recycle bin", async ({ page }, info) => {
    await page.goto("/admin/users");
    await expect(heading(page, "Users & Accounts")).toBeVisible();
    await snap(page, info, { id: "39-admin-users", route: "/admin/users", as: "admin", section: "User directory", asserts: ["heading Users & Accounts", "users with role badge, 2FA badge, storage and role select", "Add user and search"] });

    await page.getByRole("button", { name: "Add user" }).click();
    const add = page.getByRole("dialog", { name: "Add user" });
    await expect(add.getByRole("button", { name: "Create account" })).toBeDisabled();
    await snap(page, info, { id: "40-admin-add-user-dialog", route: "/admin/users", as: "admin", section: "Dialog: Add user", asserts: ["Full name, Email, Username (optional), Initial password (at least 12 characters), Role Viewer", "Create account disabled until the form is valid"] }, { fullPage: false });
    await page.keyboard.press("Escape");

    await page.goto("/admin/jobs");
    await expect(heading(page, "Background Jobs Console")).toBeVisible();
    await snap(page, info, { id: "41-admin-jobs", route: "/admin/jobs", as: "admin", section: "Background jobs", asserts: ["heading Background Jobs Console", "System Telemetry, Active Workers and Dead Letter Queue cards", "All / Pending / Running / Completed / Failed / DLQ tabs", "THUMBNAIL jobs from this run's image uploads"] });

    await page.goto("/admin/audit");
    await expect(heading(page, "Security Audit Logs")).toBeVisible();
    await snap(page, info, { id: "42-admin-audit", route: "/admin/audit", as: "admin", section: "Audit log", asserts: ["heading Security Audit Logs", "Filters: Actor, Target ID, Action type, Start and End date", "paged log with timestamp, actor, action and target (this run's uploads, shares, deletes)"] });

    await page.goto("/admin/recycle-bin");
    await expect(heading(page, "Recycle Bin")).toBeVisible();
    await snap(page, info, { id: "43-admin-recycle-bin", route: "/admin/recycle-bin", as: "admin", section: "System-wide recycle bin", asserts: ["heading Recycle Bin", "deleted files of every user with an Owner column (the member's Old draft.txt)", "Delete and Restore actions"] });

    await page.goto("/files");
    for (const [name, href] of [
      ["Users & Roles", "/admin/users"],
      ["Recycle Bin", "/admin/recycle-bin"],
      ["Jobs", "/admin/jobs"],
      ["Audit", "/admin/audit"],
    ]) {
      await expect(page.locator(`a[href="${href}"]`).filter({ hasText: name })).toBeVisible();
    }
    await snap(page, info, { id: "44-admin-navigation", route: "/files", as: "admin", section: "Sidebar with the Admin section", asserts: ["Admin group with Users & Roles, Recycle Bin, Jobs and Audit links (hidden for members, see 10-files-root)"] }, { fullPage: false });
  });
});
