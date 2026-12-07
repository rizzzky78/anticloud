import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";

/**
 * Route snapshots: one PNG per page route / section / dialog, plus a JSONL
 * manifest describing each, so the test report can embed them with context.
 *
 *   test-results/route-snapshots/<id>.png
 *   test-results/route-snapshots/manifest.jsonl
 *
 * Every screenshot is also attached to the Playwright HTML report.
 */
export const SNAPSHOT_DIR = join(process.cwd(), "test-results", "route-snapshots");

/** Tallest full-page capture; longer pages are cut at this height. */
const MAX_HEIGHT = 4000;

export interface SnapshotEntry {
  /** Stable, sortable file id, e.g. "03-files-upload-dialog". */
  id: string;
  /** Route as visited (dynamic segments shown as placeholders), e.g. "/files/[id]". */
  route: string;
  /** Account the page was viewed as. */
  as: "anonymous" | "member" | "admin";
  /** Section, tab or dialog shown. */
  section: string;
  /** What is on screen and what the test asserted before capturing. */
  asserts: string[];
}

/**
 * Captures the page (or one element, e.g. a dialog) after the caller's
 * assertions have passed. Animations are disabled and the caret hidden;
 * fonts and on-screen images are awaited so captures are stable.
 *
 * Full-page captures grow the viewport to the document height first: the app
 * shell's sidebar is sized to the viewport, so a plain fullPage screenshot of
 * a long page would show it cut off above a blank strip.
 */
export async function snap(
  page: Page,
  info: TestInfo,
  entry: SnapshotEntry,
  opts: { target?: Locator; fullPage?: boolean } = {},
): Promise<void> {
  mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const fullPage = !opts.target && (opts.fullPage ?? true);
  const viewport = page.viewportSize();
  let grown = false;

  if (fullPage && viewport) {
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    if (height > viewport.height) {
      await page.setViewportSize({ width: viewport.width, height: Math.min(height, MAX_HEIGHT) });
      grown = true;
    }
  }
  try {
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    // Every image on screen has finished loading and, for thumbnails that fade
    // in once React handles onLoad (components/file-thumbnail.tsx), is shown.
    await page.waitForFunction(() =>
      Array.from(document.images).every((img) => {
        const r = img.getBoundingClientRect();
        const onScreen = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
        return !onScreen || (img.complete && !img.classList.contains("opacity-0"));
      }),
    );
    const path = join(SNAPSHOT_DIR, `${entry.id}.png`);
    const shot = { path, animations: "disabled" as const, caret: "hide" as const };
    const body = opts.target ? await opts.target.screenshot(shot) : await page.screenshot({ ...shot, fullPage });
    await info.attach(`${entry.id} — ${entry.route} — ${entry.section}`, { body, contentType: "image/png" });
    const captured = page.viewportSize();
    appendFileSync(
      join(SNAPSHOT_DIR, "manifest.jsonl"),
      JSON.stringify({
        ...entry,
        url: new URL(page.url()).pathname + new URL(page.url()).search,
        viewport: viewport ? `${viewport.width}x${viewport.height}` : null,
        captured: captured ? `${captured.width}x${captured.height}` : null,
        scope: opts.target ? "element" : fullPage ? "full page" : "viewport",
        test: info.titlePath.slice(1).join(" › "),
      }) + "\n",
    );
  } finally {
    if (grown && viewport) await page.setViewportSize(viewport);
  }
}

/** Waits until no toast is left on screen, so it does not cover the next capture. */
export async function waitForToastsToClear(page: Page): Promise<void> {
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
}
