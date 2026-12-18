import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Page, Download } from "playwright";
import { getSettings, logEvent } from "../db.js";
import { safeFileName } from "../archive/storage.js";
import type { BrowserState } from "../../shared/types.js";

/**
 * One visible Chromium window, driven by Playwright.
 *
 * Privacy guarantees:
 * - You log in yourself. This code never reads, fills or records any login field.
 * - The browser context is in-memory only: no profile directory, nothing persisted,
 *   and cookies / session tokens are never exported (no storageState, no tracing,
 *   no HAR, no screenshots).
 * - Closing the window discards the session.
 */

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let mainPage: Page | null = null;
let lastError: string | null = null;
/** When true, the automation handles downloads itself and the manual handler stands aside. */
let automationOwnsDownloads = false;

export function setAutomationOwnsDownloads(v: boolean) {
  automationOwnsDownloads = v;
}

export function getContext(): BrowserContext | null {
  return context;
}

export function getMainPage(): Page | null {
  if (mainPage && mainPage.isClosed()) {
    mainPage = context?.pages().find((p) => !p.isClosed()) ?? null;
  }
  return mainPage;
}

export function browserState(): BrowserState {
  const page = getMainPage();
  return { open: !!browser?.isConnected(), url: page ? safeUrl(page.url()) : null, error: lastError };
}

/** Strip the per-session cpsess token from URLs before showing or logging them. */
export function safeUrl(u: string): string {
  return u.replace(/\/cpsess\d+/g, "/cpsess…").replace(/([?&](?:session|token|cpsess)[^=]*=)[^&]+/gi, "$1…");
}

async function saveManualDownload(download: Download) {
  if (automationOwnsDownloads) return;
  const folder = getSettings().watchFolder;
  const name = safeFileName(download.suggestedFilename());
  try {
    fs.mkdirSync(folder, { recursive: true });
    const tmp = path.join(folder, `${name}.oa-part`);
    await download.saveAs(tmp);
    let final = path.join(folder, name);
    let n = 2;
    while (fs.existsSync(final)) final = path.join(folder, name.replace(/(\.tar\.gz|\.tgz)?$/, (e) => `-${n++}${e}`));
    fs.renameSync(tmp, final);
    logEvent(null, "info", `Browser download saved to the watch folder: ${path.basename(final)}`);
  } catch (e) {
    logEvent(null, "error", `Could not save browser download ${name}: ${(e as Error).message}`);
  }
}

function attach(page: Page) {
  page.on("download", (d) => void saveManualDownload(d));
}

export async function launchBrowser(): Promise<BrowserState> {
  if (browser?.isConnected()) {
    await getMainPage()?.bringToFront().catch(() => {});
    return browserState();
  }
  lastError = null;
  try {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({
      headless: process.env.OA_HEADLESS === "1",
      executablePath: process.env.OA_CHROMIUM_PATH || undefined,
    });
  } catch (e) {
    const msg = (e as Error).message;
    lastError = /Executable doesn't exist|install/i.test(msg)
      ? "Chromium is not installed for Playwright yet. Run:  npx playwright install chromium"
      : msg.split("\n")[0];
    browser = null;
    throw new Error(lastError);
  }
  browser.on("disconnected", () => {
    browser = null;
    context = null;
    mainPage = null;
    logEvent(null, "info", "Browser window closed; the login session has been discarded.");
  });
  context = await browser.newContext({ acceptDownloads: true, viewport: null });
  context.on("page", attach);
  mainPage = await context.newPage();
  const url = getSettings().whmUrl;
  if (url) {
    await mainPage.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch((e) => {
      lastError = `Could not open ${url}: ${(e as Error).message.split("\n")[0]}`;
    });
  }
  logEvent(null, "info", "Visible browser opened. Log in to WHM yourself — the app never sees your password.");
  return browserState();
}

export async function showWhm(): Promise<void> {
  const page = getMainPage();
  if (!page) throw new Error("Open the browser first.");
  const url = getSettings().whmUrl;
  if (url && !page.url().startsWith(new URL(url).origin)) await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.bringToFront();
}

export async function closeBrowser(): Promise<void> {
  const b = browser;
  browser = null;
  context = null;
  mainPage = null;
  await b?.close().catch(() => {});
}
