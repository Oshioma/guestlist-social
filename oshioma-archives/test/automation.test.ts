// Drives the real Mode B automation, in real (headless) Chromium, against a simulated
// WHM/cPanel. Skips when no Chromium is available.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tempEnv, waitFor } from "./helpers.js";
import { startMockWhm } from "./mock-whm.js";

const CHROME = process.env.OA_CHROMIUM_PATH || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome";
const haveChrome = fs.existsSync(CHROME);
const env = tempEnv("automation");
process.env.OA_HEADLESS = "1";
process.env.OA_CHROMIUM_PATH = CHROME;
process.env.OA_POLL_MS = "300";
process.env.OA_UI_TIMEOUT_MS = "8000";

const mock = await startMockWhm({
  readyAfterMs: 700,
  accounts: [
    { user: "tiny", domain: "tiny-site.com" },
    { user: "second", domain: "second-site.com" },
    { user: "robot", domain: "robot-check.com", behaviour: "captcha" },
    { user: "slowpoke", domain: "slow-backup.com", behaviour: "never" },
    { user: "nope", domain: "denied.com", behaviour: "denied" },
    { user: "later", domain: "later-site.com" },
  ],
});

const { boot } = await import("../src/server/index.js");
const db = await import("../src/server/db.js");
const { previewCsv, commitImport } = await import("../src/server/csv.js");
const session = await import("../src/server/browser/session.js");
const auto = await import("../src/server/browser/automation.js");

boot({ watcher: false });
commitImport(
  previewCsv(
    "Domain,User,Disk Used\ntiny-site.com,tiny,5M\nsecond-site.com,second,50M\nrobot-check.com,robot,60M\nslow-backup.com,slowpoke,70M\ndenied.com,nope,80M\nlater-site.com,later,90M\n",
  ),
);
db.saveSettings({ whmUrl: mock.url, backupTimeoutMinutes: 60 });
const id = (u: string) => db.getAccountByUsername(u)!.id;
const finished = () => waitFor(() => !auto.automationState().running, 60000, "automation run to finish");

test("Mode B end to end", { skip: !haveChrome && "Chromium not available" }, async (t) => {
  await t.test("disabled until provider permission is confirmed", async () => {
    await session.launchBrowser();
    assert.throws(() => auto.startAutomation([id("tiny")]), /disabled/);
    assert.throws(() => auto.confirmPermission("yes", null), /exactly/);
    auto.confirmPermission("My hosting provider permits browser automation", "ticket 12345");
    assert.equal(auto.automationState().permissionConfirmed, true);
  });

  await t.test("the person logs in themselves (simulated here)", async () => {
    const page = session.getMainPage()!;
    await page.fill("#user", "reseller");
    await page.fill("#pass", "typed-by-the-person");
    await page.click("button[type=submit]");
    await page.waitForURL(/cpsess/);
  });

  await t.test("first run must be exactly one test account", () => {
    assert.throws(() => auto.startAutomation([id("tiny"), id("second")]), /one small test account/);
  });

  await t.test("test account: full sequence, download, verify, unlock", async () => {
    auto.startAutomation([id("tiny")]);
    await finished();
    const s = auto.automationState();
    assert.equal(s.stoppedReason, null, s.log.map((l) => l.message).join("\n"));
    const a = db.getAccount(id("tiny"))!;
    assert.equal(a.backupStatus, "generated");
    assert.equal(a.downloadStatus, "downloaded");
    assert.ok(["verified", "warning"].includes(a.verifyStatus));
    assert.equal(a.isTest, true);
    assert.equal(s.testPassed, true);
    assert.equal(mock.state.generations.tiny, 1, "Generate Backup clicked exactly once");
    const ar = db.archivesForAccount(a.id)[0];
    assert.equal(ar.gzipOk, true);
    assert.equal(ar.checksumOk, true);
    assert.equal(session.getContext()!.pages().length, 1, "cPanel tab closed afterwards");
  });

  await t.test("finds accounts that are not on the first page of List Accounts", async () => {
    auto.startAutomation([id("later")]);
    await finished();
    assert.equal(auto.automationState().stoppedReason, null);
    assert.ok(["verified", "warning"].includes(db.getAccount(id("later"))!.verifyStatus));
  });

  await t.test("stops on CAPTCHA without generating anything", async () => {
    auto.startAutomation([id("robot"), id("second")]);
    await finished();
    assert.match(auto.automationState().stoppedReason ?? "", /CAPTCHA/i);
    assert.equal(mock.state.generations.robot, undefined);
    assert.equal(db.getAccount(id("second"))!.downloadStatus, "pending", "run halted; next account untouched");
  });

  await t.test("stops on permission denied", async () => {
    auto.startAutomation([id("nope")]);
    await finished();
    assert.match(auto.automationState().stoppedReason ?? "", /permission/i);
  });

  await t.test("timeout after generation => needs_check, never regenerated", async () => {
    db.saveSettings({ backupTimeoutMinutes: 0.03 });
    auto.startAutomation([id("slowpoke")]);
    await finished();
    assert.match(auto.automationState().stoppedReason ?? "", /Timed out/);
    assert.equal(db.getAccount(id("slowpoke"))!.backupStatus, "needs_check");
    assert.equal(mock.state.generations.slowpoke, 1);
    assert.throws(() => auto.startAutomation([id("slowpoke")]), /never regenerated/);
    // Once the server finishes, "download existing backup" fetches it without regenerating.
    mock.makeReady("slowpoke");
    db.saveSettings({ backupTimeoutMinutes: 60 });
    auto.startAutomation([id("slowpoke")], { downloadOnly: true });
    await finished();
    assert.equal(auto.automationState().stoppedReason, null, auto.automationState().log.slice(-5).map((l) => l.message).join("\n"));
    assert.equal(mock.state.generations.slowpoke, 1, "still exactly one generation");
    assert.ok(["verified", "warning"].includes(db.getAccount(id("slowpoke"))!.verifyStatus));
  });

  await t.test("stops when the login session expires", async () => {
    await session.getContext()!.clearCookies();
    auto.startAutomation([id("second")]);
    await finished();
    assert.match(auto.automationState().stoppedReason ?? "", /expired|logged out|logged in/i);
    assert.equal(mock.state.generations.second, undefined);
  });

  await t.test("privacy: no credentials or cookies stored by the app", () => {
    const dbFile = fs.readFileSync(`${env.root}/Database/archives.sqlite`);
    assert.ok(!dbFile.includes("typed-by-the-person"), "password never in the database");
    assert.ok(!dbFile.includes("whostmgrsession"), "session cookie never in the database");
    assert.ok(!dbFile.includes("cpsess7654321"), "session token never logged");
  });
});

test.after(async () => {
  await session.closeBrowser();
  await mock.close();
  env.cleanup();
});
