import fs from "node:fs";
import path from "node:path";
import type { Page, Frame, Locator } from "playwright";
import { DIRS } from "../config.js";
import {
  archivesForAccount,
  getAccount,
  getDb,
  getSetting,
  getSettings,
  logEvent,
  now,
  setSetting,
  updateAccount,
} from "../db.js";
import { enqueue } from "../jobs.js";
import { safeFileName } from "../archive/storage.js";
import type { Account, AutomationState } from "../../shared/types.js";
import { getContext, getMainPage, safeUrl, setAutomationOwnsDownloads } from "./session.js";
import { detectBlocker, guard, StopError } from "./guards.js";

/**
 * MODE B — browser automation through the normal, visible WHM and cPanel pages.
 *
 * Hard rules enforced here:
 * - Disabled until you confirm your provider permits browser automation.
 * - One account at a time. The first run must be a single test account, and it must
 *   download and verify successfully before the rest can be processed.
 * - Only clicks the same links and buttons a person would. No API calls, no hidden endpoints.
 * - Stops immediately on CAPTCHA, expired login or permission denied.
 * - Never changes passwords, quotas, DNS or settings; never deletes anything on the server.
 * - Never clicks "Generate Backup" twice for the same account: once clicked, the account is
 *   marked so it can only be downloaded (not regenerated) until you clear it yourself.
 */

export const STEPS = [
  "",
  "Locate the account row in List Accounts",
  "Open cPanel (orange cPanel icon)",
  "Open Backup",
  "Choose Download a Full Account Backup",
  "Select Home Directory",
  "Generate the backup",
  "Wait for confirmed completion",
  "Download the completed archive",
  "Verify the downloaded archive",
  "Record the result",
  "Continue to the next account",
];

const POLL_MS = Number(process.env.OA_POLL_MS || 20_000);
const UI_TIMEOUT = Number(process.env.OA_UI_TIMEOUT_MS || 30_000);

const state: AutomationState = {
  permissionConfirmed: false,
  permissionStatement: null,
  permissionReference: null,
  permissionConfirmedAt: null,
  testPassed: false,
  testAccountId: null,
  running: false,
  stopRequested: false,
  currentAccountId: null,
  currentStep: 0,
  stepLabel: null,
  stoppedReason: null,
  queue: [],
  log: [],
};

export function automationState(): AutomationState {
  const perm = getSetting<{ statement: string; reference: string | null; at: string } | null>("automation_permission", null);
  state.permissionConfirmed = !!perm;
  state.permissionStatement = perm?.statement ?? null;
  state.permissionReference = perm?.reference ?? null;
  state.permissionConfirmedAt = perm?.at ?? null;
  state.testPassed = getSetting("automation_test_passed", false);
  state.testAccountId = getSetting<number | null>("automation_test_account", null);
  return { ...state, log: state.log.slice(-200) };
}

export const REQUIRED_STATEMENT = "My hosting provider permits browser automation";

export function confirmPermission(statement: string, reference: string | null) {
  if (statement.trim().toLowerCase() !== REQUIRED_STATEMENT.toLowerCase()) {
    throw new Error(`Type the sentence exactly: "${REQUIRED_STATEMENT}"`);
  }
  setSetting("automation_permission", { statement: statement.trim(), reference: reference?.trim() || null, at: now() });
  logEvent(null, "info", `Browser automation enabled. Provider permission confirmed${reference ? ` (reference: ${reference})` : ""}.`);
}

export function revokePermission() {
  setSetting("automation_permission", null);
  if (state.running) state.stopRequested = true;
  logEvent(null, "info", "Browser automation disabled.");
}

function log(level: AutomationState["log"][number]["level"], message: string, accountId: number | null = state.currentAccountId) {
  state.log.push({ at: now(), level, message });
  if (state.log.length > 500) state.log.splice(0, state.log.length - 500);
  logEvent(accountId, level, `[automation] ${message}`);
}

function step(n: number) {
  state.currentStep = n;
  state.stepLabel = STEPS[n];
  log("info", `Step ${n}: ${STEPS[n]}`);
}

function checkStop() {
  if (state.stopRequested) throw new StopError("stopped", "Stopped at your request.");
}

export function requestStop() {
  if (state.running) {
    state.stopRequested = true;
    log("warn", "Stop requested — finishing the current step safely.");
  }
}

/** The smallest active, not-yet-done account: the recommended first test. */
export function suggestTestAccount(accounts: Account[]): Account | null {
  return (
    accounts
      .filter((a) => !a.suspended && a.downloadStatus !== "downloaded" && a.backupStatus === "pending")
      .sort((a, b) => (a.diskUsedBytes ?? Infinity) - (b.diskUsedBytes ?? Infinity))[0] ?? null
  );
}

export function startAutomation(accountIds: number[], opts: { downloadOnly?: boolean } = {}): void {
  const s = automationState();
  if (!s.permissionConfirmed) throw new Error("Browser automation is disabled until you confirm your provider permits it.");
  if (s.running) throw new Error("Automation is already running.");
  const page = getMainPage();
  if (!page) throw new Error("Open the browser and log in to WHM first.");
  if (!getSettings().whmUrl) throw new Error("Set your WHM address in Settings first.");
  const ids = [...new Set(accountIds)];
  if (!ids.length) throw new Error("No accounts selected.");
  if (!s.testPassed && ids.length !== 1) {
    throw new Error("Start with one small test account. The rest unlock after it downloads and verifies successfully.");
  }
  for (const id of ids) {
    const a = getAccount(id);
    if (!a) throw new Error(`Unknown account ${id}`);
    if (!opts.downloadOnly && ["generation_started", "needs_check", "in_progress"].includes(a.backupStatus)) {
      throw new Error(
        `${a.domain}: a backup may already have been started (${a.backupStatus}). Use "Download existing backup" or clear the flag after checking cPanel yourself — backups are never regenerated automatically.`,
      );
    }
  }
  if (!s.testPassed) {
    setSetting("automation_test_account", ids[0]);
    updateAccount(ids[0], { isTest: true });
  }
  state.running = true;
  state.stopRequested = false;
  state.stoppedReason = null;
  state.queue = ids;
  log("info", `Starting ${s.testPassed ? "" : "TEST "}run for ${ids.length} account(s)${opts.downloadOnly ? " (download existing backup only)" : ""}.`, null);
  void runLoop(opts.downloadOnly ?? false);
}

async function runLoop(downloadOnly: boolean) {
  setAutomationOwnsDownloads(true);
  try {
    while (state.queue.length) {
      checkStop();
      const id = state.queue[0];
      const account = getAccount(id);
      state.currentAccountId = id;
      if (!account) {
        state.queue.shift();
        continue;
      }
      if (account.downloadStatus === "downloaded" && ["verified", "warning"].includes(account.verifyStatus)) {
        log("info", `${account.domain} already downloaded and verified — skipping.`);
        state.queue.shift();
        continue;
      }
      await processAccount(account, downloadOnly);
      state.queue.shift();
      step(11);
    }
    log("success", "Run finished.", null);
  } catch (e) {
    const err = e as StopError;
    state.stoppedReason = err.message;
    const lvl = err.kind === "stopped" ? "warn" : "error";
    log(lvl, `Run stopped: ${err.message}`);
  } finally {
    setAutomationOwnsDownloads(false);
    state.running = false;
    state.stopRequested = false;
    state.currentAccountId = null;
    state.currentStep = 0;
    state.stepLabel = null;
    state.queue = [];
  }
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function visible(l: Locator): Promise<boolean> {
  return l.first().isVisible().catch(() => false);
}

/** Find the first visible locator among frames for a set of selectors / builders. */
async function findIn(page: Page, build: (f: Frame) => Locator): Promise<Locator | null> {
  for (const f of page.frames()) {
    const l = build(f);
    if (await visible(l)) return l.first();
  }
  return null;
}

async function settle(page: Page) {
  await page.waitForLoadState("domcontentloaded", { timeout: UI_TIMEOUT }).catch(() => {});
  await page.waitForTimeout(400);
}

/** Click, then wait for the navigation it causes (if any) to finish before looking at the page. */
async function clickAndSettle(page: Page, target: Locator, action: (l: Locator) => Promise<void> = (l) => l.click()) {
  const nav = page
    .waitForEvent("framenavigated", { predicate: (f) => f === page.mainFrame(), timeout: Math.min(UI_TIMEOUT, 4000) })
    .catch(() => null);
  await action(target);
  await nav;
  await settle(page);
}

async function processAccount(account: Account, downloadOnly: boolean) {
  const whm = getMainPage();
  const ctx = getContext();
  if (!whm || !ctx) throw new StopError("auth", "The browser was closed.");
  let generationClicked = false;
  let cpanel: Page | null = null;
  updateAccount(account.id, { backupStatus: downloadOnly ? account.backupStatus : "in_progress", startedAt: account.startedAt ?? now(), lastError: null });

  try {
    // 1. Locate row
    step(1);
    await guard(whm);
    const row = await locateAccountRow(whm, account);
    checkStop();

    // 2. cPanel icon
    step(2);
    const icon = row
      .locator('a[href*="xfercpanel"], a[title*="cPanel" i], a[aria-label*="cPanel" i], a:has(img[alt*="cPanel" i])')
      .first();
    if (!(await visible(icon))) throw new StopError("ui", "Could not find the cPanel login icon in the account row.");
    const popupP = ctx.waitForEvent("page", { timeout: UI_TIMEOUT }).catch(() => null);
    await icon.click();
    cpanel = (await popupP) ?? whm;
    await cpanel.waitForURL((u) => u.href !== "about:blank", { timeout: UI_TIMEOUT }).catch(() => {});
    await settle(cpanel);
    await guard(cpanel);
    log("info", `cPanel opened for ${account.username} (${safeUrl(cpanel.url())}).`);
    checkStop();

    // 3. Backup
    step(3);
    await openBackupSection(cpanel);
    await guard(cpanel);
    checkStop();

    // 4. Full account backup
    step(4);
    const full =
      (await findIn(cpanel, (f) => f.getByRole("link", { name: /Download a Full (Account )?Backup/i }))) ??
      (await findIn(cpanel, (f) => f.getByRole("button", { name: /Download a Full (Account )?Backup/i }))) ??
      (await findIn(cpanel, (f) => f.getByRole("link", { name: /^\s*Full Backup\s*$/i })));
    if (!full) throw new StopError("ui", 'Could not find "Download a Full Account Backup" on the Backup page.');
    await clickAndSettle(cpanel, full);
    await guard(cpanel);
    const listUrl = cpanel.url();
    const before = await readBackupList(cpanel, account.username);
    log("info", `Existing backups on server: ${before.completed.length} completed, ${before.inProgress.length} in progress.`);

    let targetName: string | null = null;
    if (downloadOnly) {
      if (before.inProgress.length) throw new StopError("uncertain", "A backup is still in progress on the server. Try again later.");
      targetName = before.completed.sort().at(-1) ?? null;
      if (!targetName) throw new StopError("ui", "No completed backup found on the server to download.");
      log("info", `Download-only mode: using existing backup ${targetName}.`);
    } else {
      if (before.inProgress.length) {
        throw new StopError("uncertain", "A backup is already in progress on the server for this account — not starting another.");
      }

      // 5. Home Directory
      step(5);
      await selectHomeDirectory(cpanel);
      checkStop();

      // 6. Generate (exactly once)
      step(6);
      const gen =
        (await findIn(cpanel, (f) => f.getByRole("button", { name: /Generate Backup/i }))) ??
        (await findIn(cpanel, (f) => f.locator('input[type="submit"][value*="Generate" i]')));
      if (!gen) throw new StopError("ui", 'Could not find the "Generate Backup" button.');
      // Record BEFORE clicking, so a crash can never lead to a second click.
      updateAccount(account.id, { backupStatus: "generation_started", generationStartedAt: now() });
      generationClicked = true;
      await clickAndSettle(cpanel, gen);
      await guard(cpanel);
      const confirmed = await cpanel
        .getByText(/Full Backup in Progress|backup is (now )?in progress|backup has been (queued|started)|You will receive an email/i)
        .first()
        .waitFor({ timeout: 60_000 })
        .then(() => true)
        .catch(() => false);
      if (!confirmed) throw new StopError("uncertain", "Clicked Generate Backup but cPanel did not confirm the backup started.");
      log("info", "cPanel confirmed the backup is being generated.");

      // 7. Wait for completion
      step(7);
      targetName = await waitForNewBackup(cpanel, listUrl, account.username, new Set([...before.completed, ...before.inProgress]));
      updateAccount(account.id, { backupStatus: "generated" });
      log("success", `Backup ready on server: ${targetName}`);
    }

    // 8. Download
    step(8);
    await guard(cpanel);
    const link = await findIn(cpanel, (f) => f.getByRole("link", { name: new RegExp(`^\\s*${esc(targetName!)}\\s*$`) }));
    if (!link) throw new StopError("ui", `Could not find the download link for ${targetName}.`);
    updateAccount(account.id, { downloadStatus: "downloading" });
    const dlP = cpanel.waitForEvent("download", { timeout: 120_000 });
    await link.click();
    const download = await dlP.catch(() => null);
    if (!download) throw new StopError("ui", "Clicking the backup link did not start a download.");
    fs.mkdirSync(DIRS.incoming, { recursive: true });
    const fileName = safeFileName(download.suggestedFilename() || targetName!);
    const tmp = path.join(DIRS.incoming, `${fileName}.oa-part`);
    await download.saveAs(tmp);
    const failure = await download.failure();
    if (failure) {
      fs.rmSync(tmp, { force: true });
      updateAccount(account.id, { downloadStatus: "failed" });
      throw new StopError("ui", `Download failed: ${failure}`);
    }
    const staged = path.join(DIRS.incoming, fileName);
    fs.renameSync(tmp, staged);
    log("info", `Downloaded ${fileName} (${(fs.statSync(staged).size / 1024 / 1024).toFixed(1)} MB).`);

    // 9. Verify
    step(9);
    const before9 = new Set(archivesForAccount(account.id).map((a) => a.id));
    const jobId = enqueue("ingest", account.id, null, { sourcePath: staged, mode: "move" });
    const result = await waitForVerification(account.id, before9, jobId);

    // 10. Record
    step(10);
    updateAccount(account.id, { backupStatus: "generated" });
    if (result === "failed") {
      throw new StopError("ui", `${account.domain}: the downloaded archive FAILED verification. Stopping so you can review it.`);
    }
    log("success", `${account.domain}: downloaded and verified (${result}).`);
    const testId = getSetting<number | null>("automation_test_account", null);
    if (!getSetting("automation_test_passed", false) && testId === account.id) {
      setSetting("automation_test_passed", true);
      log("success", "Test account passed. You can now choose to process the remaining accounts.");
    }
  } catch (e) {
    let err = e instanceof StopError ? e : new StopError("ui", (e as Error).message.split("\n")[0]);
    if (err.kind === "ui" || err.kind === "timeout") {
      // A missing button is often really a login page, CAPTCHA or permission error: report that instead.
      for (const p of [cpanel, whm]) {
        if (!p || p.isClosed()) continue;
        const blocker = await detectBlocker(p).catch(() => null);
        if (blocker && blocker.kind !== "unreadable") {
          err = new StopError(blocker.kind, blocker.detail);
          break;
        }
      }
    }
    const status = generationClicked ? "needs_check" : err.kind === "stopped" ? "pending" : "failed";
    updateAccount(account.id, {
      backupStatus: (getAccount(account.id)?.backupStatus === "generated" ? "generated" : status) as Account["backupStatus"],
      lastError: err.message,
    });
    if (generationClicked) {
      log("warn", `${account.domain}: backup generation was started, so it will NOT be started again automatically. Check cPanel, then use "Download existing backup".`);
    }
    throw err;
  } finally {
    if (cpanel && cpanel !== whm) await cpanel.close().catch(() => {});
  }
}

async function locateAccountRow(whm: Page, account: Account): Promise<Locator> {
  const cellRe = new RegExp(`^\\s*${esc(account.username)}\\s*$`, "i");
  const findRow = async (): Promise<Locator | null> => {
    for (const f of whm.frames()) {
      const rows = f.locator("tr").filter({ has: f.locator("td", { hasText: cellRe }) });
      const n = await rows.count().catch(() => 0);
      if (n === 1) return rows.first();
      if (n > 1) throw new StopError("ui", `More than one row matched ${account.username}; refusing to guess.`);
    }
    return null;
  };

  // Go to List Accounts by clicking the standard menu link.
  const menu = await findIn(whm, (f) => f.getByRole("link", { name: /^\s*List Accounts\s*$/i }));
  if (menu) {
    await clickAndSettle(whm, menu);
  } else if (!/listaccts/i.test(whm.url())) {
    const m = whm.url().match(/^(https?:\/\/[^/]+\/cpsess\d+)\//);
    if (!m) throw new StopError("auth", "You don't appear to be logged in to WHM yet. Log in in the browser window first.");
    await whm.goto(`${m[1]}/scripts4/listaccts`, { waitUntil: "domcontentloaded" });
  }
  await guard(whm);

  // Use the page's own search box to narrow the list (accounts may be paginated).
  const search = await findIn(whm, (f) =>
    f.locator('#searchtxt, input[name="searchtxt"], input[name="search"], input[type="search"]:not(#quickJump):not([name="q"])'),
  );
  if (search) {
    await search.fill(account.username);
    await clickAndSettle(whm, search, (l) => l.press("Enter"));
    await guard(whm);
    await whm.waitForTimeout(500);
  }
  let row = await findRow();
  if (!row) {
    // Same List Accounts page, asked to show everything.
    const m = whm.url().match(/^(https?:\/\/[^/]+\/cpsess\d+)\//);
    if (m) {
      await whm.goto(`${m[1]}/scripts4/listaccts?viewall=1&searchtype=user&search=${encodeURIComponent(account.username)}`, {
        waitUntil: "domcontentloaded",
      });
      await guard(whm);
      row = await findRow();
    }
  }
  if (!row) throw new StopError("ui", `Could not find ${account.username} in List Accounts.`);
  const text = (await row.innerText().catch(() => "")).toLowerCase();
  if (!text.includes(account.domain.toLowerCase())) {
    throw new StopError("ui", `The row for ${account.username} does not show ${account.domain}; refusing to continue.`);
  }
  return row;
}

async function openBackupSection(cpanel: Page) {
  let link =
    (await findIn(cpanel, (f) => f.locator("a#item_backup"))) ??
    (await findIn(cpanel, (f) => f.getByRole("link", { name: /^\s*Backup\s*$/i })));
  if (!link) {
    const search = await findIn(cpanel, (f) => f.locator("#quickjump, input#quickjump, input[name='quickjump']"));
    if (search) {
      await search.fill("Backup");
      await cpanel.waitForTimeout(800);
      link = await findIn(cpanel, (f) => f.getByRole("link", { name: /^\s*Backup\s*$/i }));
    }
  }
  if (!link) throw new StopError("ui", "Could not find the Backup section in cPanel.");
  await clickAndSettle(cpanel, link);
}

async function selectHomeDirectory(cpanel: Page) {
  for (const f of cpanel.frames()) {
    const select = f.locator("select").filter({ has: f.locator("option", { hasText: /Home Directory/i }) }).first();
    if (await select.count().catch(() => 0)) {
      const value = await select.locator("option", { hasText: /Home Directory/i }).first().getAttribute("value");
      await select.selectOption(value ?? { label: "Home Directory" });
      log("info", "Backup destination set to Home Directory.");
      return;
    }
    const radio = f.getByLabel(/Home Directory/i).first();
    if (await radio.count().catch(() => 0)) {
      await radio.check();
      log("info", "Backup destination set to Home Directory.");
      return;
    }
  }
  throw new StopError("ui", 'Could not find the "Home Directory" destination option.');
}

/** Read the "Backups Available for Download" list: completed (links) and in-progress names. */
export async function readBackupList(page: Page, username: string): Promise<{ completed: string[]; inProgress: string[] }> {
  const out = { completed: [] as string[], inProgress: [] as string[] };
  for (const f of page.frames()) {
    const script = `(() => {
      const re = new RegExp(${JSON.stringify(`backup-[\\d.]+_[\\d-]+_${esc(username)}\\.tar\\.gz`)}, "i");
      const completed = [];
      const inProgress = [];
      document.querySelectorAll("a").forEach(function (a) {
        const m = (a.textContent || "").match(re);
        if (m) completed.push(m[0]);
      });
      ((document.body && document.body.innerText) || "").split("\\n").forEach(function (line) {
        const m = line.match(re);
        if (m && /in progress|generating|running/i.test(line)) inProgress.push(m[0]);
      });
      return { completed: completed, inProgress: inProgress };
    })()`;
    const r = (await f.evaluate(script).catch(() => ({ completed: [], inProgress: [] }))) as { completed: string[]; inProgress: string[] };
    out.completed.push(...r.completed.filter((n) => !r.inProgress.includes(n)));
    out.inProgress.push(...r.inProgress);
  }
  return { completed: [...new Set(out.completed)], inProgress: [...new Set(out.inProgress)] };
}

async function waitForNewBackup(page: Page, listUrl: string, username: string, known: Set<string>): Promise<string> {
  const deadline = Date.now() + getSettings().backupTimeoutMinutes * 60_000;
  while (Date.now() < deadline) {
    if (state.stopRequested) throw new StopError("stopped", "Stopped while waiting for the backup to finish.");
    await page.waitForTimeout(POLL_MS);
    const back = await findIn(page, (f) => f.getByRole("link", { name: /^\s*Go Back\s*$/i }));
    if (back) await clickAndSettle(page, back);
    else await page.goto(listUrl, { waitUntil: "domcontentloaded" });
    await settle(page);
    await guard(page);
    const list = await readBackupList(page, username);
    const fresh = list.completed.filter((n) => !known.has(n) && !list.inProgress.includes(n));
    if (fresh.length) return fresh.sort().at(-1)!;
    state.stepLabel = `Wait for confirmed completion (${list.inProgress.length ? "server reports in progress" : "waiting for the backup to appear"})`;
  }
  throw new StopError("timeout", "Timed out waiting for the backup to finish. It may still be running — check cPanel before doing anything else.");
}

async function waitForVerification(accountId: number, known: Set<number>, ingestJobId: number): Promise<"verified" | "warning" | "failed"> {
  for (;;) {
    const fresh = archivesForAccount(accountId).find((a) => !known.has(a.id));
    if (fresh && ["verified", "warning", "failed"].includes(fresh.status)) return fresh.status as "verified" | "warning" | "failed";
    const failedIngest = getDb()
      .prepare("SELECT error FROM jobs WHERE id = ? AND status = 'failed'")
      .get(ingestJobId) as { error: string } | undefined;
    if (!fresh && failedIngest) throw new StopError("ui", `Storing the download failed: ${failedIngest.error}`);
    if (fresh) {
      const failedVerify = getDb()
        .prepare("SELECT error FROM jobs WHERE archive_id = ? AND type = 'verify' AND status = 'failed' ORDER BY id DESC LIMIT 1")
        .get(fresh.id) as { error: string } | undefined;
      if (failedVerify) throw new StopError("ui", `Verification could not run: ${failedVerify.error}`);
    }
    state.stepLabel = "Verify the downloaded archive (gzip, tar, SHA-256, contents)";
    await new Promise((r) => setTimeout(r, 1000));
  }
}
