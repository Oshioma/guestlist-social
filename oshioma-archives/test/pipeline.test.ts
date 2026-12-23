import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { tempEnv, waitFor, DEMO_CSV } from "./helpers.js";
import { buildTarGz, cpanelBackupItems } from "../scripts/lib/tarbuilder.js";

const env = tempEnv("pipeline");
const { boot, createApp } = await import("../src/server/index.js");
const db = await import("../src/server/db.js");
const { previewCsv, commitImport } = await import("../src/server/csv.js");
const { scanOnce, listUnmatched, assignUnmatched } = await import("../src/server/watcher.js");
const jobs = await import("../src/server/jobs.js");
const { computeSummary } = await import("../src/server/stats.js");
const { generateReport } = await import("../src/server/report.js");

boot({ watcher: false });
commitImport(previewCsv(DEMO_CSV));
const pad = (u: string) => ({ path: `backup-6.1.2026_10-00-00_${u}/homedir/public_html/pad.bin`, content: crypto.randomBytes(60 * 1024) });
const drop = (user: string, buf: Buffer) => {
  const p = path.join(env.watch, `backup-6.1.2026_10-00-00_${user}.tar.gz`);
  fs.writeFileSync(p, buf);
  return p;
};

test("folder structure is created", () => {
  for (const d of ["Original Backups", "Extracted Websites", "Website Previews", "Image Library", "Reports", "Database"]) {
    assert.ok(fs.existsSync(path.join(env.root, d)), d);
  }
});

test("a download is detected only once it stops growing, then stored and verified", async () => {
  const buf = buildTarGz([...cpanelBackupItems("alpha", "alpha.com", { kind: "wordpress" }), pad("alpha")]);
  const src = drop("alpha", buf);
  assert.equal(scanOnce(2).queued, 0, "first sight: not yet stable");
  assert.equal(scanOnce(2).queued, 0);
  assert.equal(scanOnce(2).queued, 1, "stable now");
  assert.equal(scanOnce(0).queued, 0, "never queued twice");
  const alpha = db.getAccountByUsername("alpha")!;
  const a = await waitFor(() => db.getAccount(alpha.id)!.verifyStatus === "verified" && db.getAccount(alpha.id), 15000, "alpha verified");
  assert.equal(a.downloadStatus, "downloaded");
  const ar = db.archivesForAccount(alpha.id)[0];
  assert.equal(ar.checksumOk, true);
  const dir = path.join(env.root, "Original Backups", "alpha.com");
  const stored = path.join(dir, "backup-6.1.2026_10-00-00_alpha.tar.gz");
  assert.ok(fs.existsSync(stored));
  assert.equal(fs.statSync(stored).mode & 0o222, 0, "original archive is read-only");
  assert.ok(fs.existsSync(src), "the download itself is left untouched in copy mode");
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "metadata.json"), "utf8"));
  assert.equal(meta.account.username, "alpha");
  assert.equal(meta.archives[0].verification.status, "verified");
  assert.match(meta.archives[0].restoration, /not attempted/);
  const sums = fs.readFileSync(path.join(dir, "checksum.sha256"), "utf8");
  assert.equal(sums.trim(), `${crypto.createHash("sha256").update(buf).digest("hex")}  backup-6.1.2026_10-00-00_alpha.tar.gz`);
});

test("corrupt downloads are reported as failed", async () => {
  const good = buildTarGz([...cpanelBackupItems("beta", "beta.org"), pad("beta")]);
  drop("beta", good.subarray(0, good.length - 500));
  scanOnce(0);
  const beta = db.getAccountByUsername("beta")!;
  const b = await waitFor(() => db.getAccount(beta.id)!.verifyStatus === "failed" && db.getAccount(beta.id), 15000, "beta failed");
  assert.match(b.lastError ?? "", /gzip/i);
  assert.equal(computeSummary().failed, 1);
});

test("unmatched downloads can be assigned manually", async () => {
  const p = path.join(env.watch, "backup-6.1.2026_10-00-00_stranger.tar.gz");
  fs.writeFileSync(p, buildTarGz([...cpanelBackupItems("stranger", "delta.io"), pad("stranger")]));
  scanOnce(0);
  assert.equal(listUnmatched().length, 1);
  assert.throws(() => assignUnmatched("/etc/passwd", 1), /not in the list/);
  const delta = db.getAccountByUsername("delta")!;
  assignUnmatched(p, delta.id);
  await waitFor(() => ["verified", "warning"].includes(db.getAccount(delta.id)!.verifyStatus), 15000, "delta verified");
});

test("pause aborts cleanly and resume finishes the job; startup recovery re-queues interrupted work", async () => {
  const gamma = db.getAccountByUsername("gamma")!;
  jobs.pauseQueue();
  drop("gamma", buildTarGz([...cpanelBackupItems("gamma", "gamma.net"), pad("gamma")]));
  scanOnce(0);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(db.getAccount(gamma.id)!.downloadStatus, "pending", "nothing runs while paused");
  // Simulate a crash mid-job: a job left 'running' plus a stray partial file.
  db.getDb().prepare("UPDATE jobs SET status='running' WHERE status='queued'").run();
  const partial = path.join(env.root, "Original Backups", "gamma.net");
  fs.mkdirSync(partial, { recursive: true });
  fs.writeFileSync(path.join(partial, "half.tar.gz.partial"), "x");
  jobs.recoverQueue();
  assert.ok(!fs.existsSync(path.join(partial, "half.tar.gz.partial")), "partial temp removed");
  assert.equal(jobs.queuedCount(), 1);
  jobs.resumeQueue();
  await waitFor(() => db.getAccount(gamma.id)!.verifyStatus === "verified", 15000, "gamma verified after resume");
});

test("summary and completion report", async () => {
  const s = computeSummary();
  assert.equal(s.totalWebsites, 4);
  assert.equal(s.verified, 3);
  assert.equal(s.failed, 1);
  assert.equal(s.quotaAlerts.over, 1);
  assert.equal(s.quotaAlerts.near, 1);
  assert.ok(s.storage.estimatedTotalWithExtractionBytes > s.storage.estimatedArchiveBytes);
  const files = generateReport();
  const html = fs.readFileSync(path.join(env.root, "Reports", files.html), "utf8");
  assert.match(html, /Archive integrity is not the same as a successful restoration/);
  assert.match(html, /info@alpha\.com/);
  assert.match(html, /Nameservers point to HostGator/);
  assert.match(html, /beta\.org/);
  const csv = fs.readFileSync(path.join(env.root, "Reports", files.csv), "utf8");
  assert.equal(csv.trim().split("\n").length, 5);
  assert.ok(!html.includes("not-a-real-secret") && !html.includes("$6$"), "no secrets from configs leak into reports");
});

test("HTTP: localhost-only host check, CSRF header, and API", async () => {
  const app = createApp(0);
  const server = await new Promise<import("node:http").Server>((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  const port = (server.address() as AddressInfo).port;
  // createApp(0) allows host "127.0.0.1:0"; rebuild with the real port.
  server.close();
  const app2 = createApp(port);
  const s2 = await new Promise<import("node:http").Server>((r) => {
    const s = app2.listen(port, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    const ok = await fetch(`${base}/api/summary`);
    assert.equal(ok.status, 200);
    const http = await import("node:http");
    const evilStatus = await new Promise<number>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: "/api/summary", headers: { Host: "evil.example" } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on("error", reject);
    });
    assert.equal(evilStatus, 403, "DNS-rebinding host rejected");
    const csrf = await fetch(`${base}/api/jobs/pause`, { method: "POST" });
    assert.equal(csrf.status, 403, "POST without app header rejected");
    const bad = await fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Oshioma": "1" },
      body: JSON.stringify({ whmUrl: "https://me:secret@host.example:2087" }),
    });
    assert.equal(bad.status, 400, "credentials in URL refused");
    const traversal = await fetch(`${base}/api/reports/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(traversal.status, 404);
    const accts = (await (await fetch(`${base}/api/accounts`)).json()) as unknown[];
    assert.equal(accts.length, 4);
  } finally {
    s2.close();
  }
});

test.after(() => env.cleanup());
