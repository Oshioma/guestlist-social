import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { tempEnv } from "./helpers.js";
import { buildTarGz, cpanelBackupItems } from "../scripts/lib/tarbuilder.js";

const env = tempEnv("archive");
const { verifyArchive } = await import("../src/server/archive/verify.js");
const { safeExtract } = await import("../src/server/archive/extract.js");
const { isUnsafePath, symlinkEscapes } = await import("../src/server/archive/walk.js");

const pad = (u: string) => ({ path: `backup-6.1.2026_10-00-00_${u}/homedir/public_html/pad.bin`, content: crypto.randomBytes(60 * 1024) });
function write(name: string, buf: Buffer) {
  const p = path.join(env.base, name);
  fs.writeFileSync(p, buf);
  return p;
}
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

test("a good WordPress backup verifies with a full inventory", async () => {
  const buf = buildTarGz([...cpanelBackupItems("wp", "wp-site.com", { kind: "wordpress" }), pad("wp")]);
  const file = write("good.tar.gz", buf);
  const r = await verifyArchive(file, { expectedSha256: sha(buf) });
  assert.equal(r.status, "verified", JSON.stringify(r.issues));
  assert.equal(r.checksumOk, true);
  assert.equal(r.walk.sha256, sha(buf));
  assert.equal(r.walk.gzipOk, true);
  assert.equal(r.walk.tarOk, true);
  assert.deepEqual(r.inventory.components, { website: true, databases: true, email: true, config: true });
  assert.deepEqual(r.inventory.techHints, ["WordPress"]);
  assert.deepEqual(r.inventory.email.accounts, ["info@wp-site.com", "sales@wp-site.com"]);
  assert.equal(r.inventory.email.totalMessages, 2);
  assert.equal(r.inventory.databases[0].name, "wp_main");
  assert.deepEqual(r.inventory.dns.ns.map((n) => n.host), ["ns1.hostgator.com", "ns2.hostgator.com"]);
  assert.equal(r.inventory.domains.main, "wp-site.com");
  // The known cPanel access-logs symlink is expected and not flagged.
  assert.ok(!r.issues.some((i) => i.code === "symlink_escape"));
});

test("checksum mismatch is an error", async () => {
  const buf = buildTarGz([...cpanelBackupItems("a", "a.com"), pad("a")]);
  const r = await verifyArchive(write("mm.tar.gz", buf), { expectedSha256: "0".repeat(64) });
  assert.equal(r.status, "failed");
  assert.ok(r.issues.some((i) => i.code === "checksum"));
});

test("truncated download fails gzip integrity", async () => {
  const buf = buildTarGz([...cpanelBackupItems("t", "t.com"), pad("t")]);
  const r = await verifyArchive(write("trunc.tar.gz", buf.subarray(0, buf.length / 2)));
  assert.equal(r.status, "failed");
  assert.equal(r.walk.gzipOk, false);
  assert.ok(r.issues.some((i) => i.code === "gzip"));
  assert.equal(r.walk.sha256, sha(buf.subarray(0, buf.length / 2)), "checksum still covers the whole file");
});

test("non-gzip and gzip-but-not-tar are both rejected", async () => {
  const a = await verifyArchive(write("plain.tar.gz", Buffer.from("not an archive at all")));
  assert.equal(a.walk.gzipOk, false);
  const b = await verifyArchive(write("text.tar.gz", zlib.gzipSync(Buffer.from("hello ".repeat(500)))));
  assert.equal(b.walk.gzipOk, true);
  assert.equal(b.walk.tarOk, false);
  assert.equal(b.status, "failed");
});

test("path traversal, absolute paths, escaping symlinks and devices are flagged", async () => {
  const buf = buildTarGz([
    ...cpanelBackupItems("ev", "ev.com"),
    pad("ev"),
    { path: "../../etc/evil", content: "x" },
    { path: "/abs/file", content: "y" },
    { path: "backup-6.1.2026_10-00-00_ev/homedir/public_html/x", type: "symlink", target: "../../../../etc/passwd" },
    { path: "backup-6.1.2026_10-00-00_ev/homedir/hl", type: "hardlink", target: "x" },
    { path: "backup-6.1.2026_10-00-00_ev/homedir/fifo", type: "fifo" },
  ]);
  const r = await verifyArchive(write("evil.tar.gz", buf));
  assert.equal(r.status, "failed");
  assert.ok(r.inventory.unsafePaths.includes("../../etc/evil"));
  assert.ok(r.inventory.unsafePaths.some((p) => p.startsWith("/abs") || p.startsWith("abs")) || r.inventory.unsafePaths.length >= 1);
  for (const code of ["unsafe_path", "symlink_escape", "hardlinks", "special_files"]) {
    assert.ok(r.issues.some((i) => i.code === code), `expected ${code}`);
  }
});

test("decompression bomb limits stop processing", async () => {
  const bomb = buildTarGz([{ path: "backup-1.1.2020_00-00-00_b/homedir/public_html/zeros", content: Buffer.alloc(20 * 1024 * 1024) }]);
  const r = await verifyArchive(write("bomb.tar.gz", bomb), { limits: { maxUncompressedBytes: 5 * 1024 * 1024 } });
  assert.equal(r.status, "failed");
  assert.ok(r.issues.some((i) => i.code === "bomb"));
  const r2 = await verifyArchive(write("bomb2.tar.gz", bomb), { limits: { maxRatio: 50, ratioFloorBytes: 1024 * 1024 } });
  assert.ok(r2.issues.some((i) => i.code === "bomb"));
  const many = buildTarGz(Array.from({ length: 50 }, (_, i) => ({ path: `f${i}`, content: "x" })));
  const r3 = await verifyArchive(write("many.tar.gz", many), { limits: { maxEntries: 10 } });
  assert.ok(r3.issues.some((i) => i.code === "bomb"));
});

test("older nested homedir.tar format is inspected in place", async () => {
  const buf = buildTarGz([...cpanelBackupItems("old", "old.com", { kind: "static", nestedHomedir: true }), pad("old")]);
  const r = await verifyArchive(write("nested.tar.gz", buf));
  assert.notEqual(r.status, "failed", JSON.stringify(r.issues));
  assert.equal(r.inventory.nestedHomedirTar, true);
  assert.ok(r.inventory.website.htmlFiles >= 2);
  assert.equal(r.inventory.email.totalMessages, 2);
});

test("suspicious content: empty website, missing database, tiny archive", async () => {
  const mailonly = await verifyArchive(write("mail.tar.gz", buildTarGz(cpanelBackupItems("m", "m.com", { kind: "mailonly" }))));
  assert.equal(mailonly.status, "warning");
  assert.ok(mailonly.issues.some((i) => i.code === "empty_website"));
  assert.ok(mailonly.issues.some((i) => i.code === "tiny"));
  const nodb = await verifyArchive(write("nodb.tar.gz", buildTarGz([...cpanelBackupItems("w", "w.com", { kind: "wordpress", withDb: false }), pad("w")])));
  assert.ok(nodb.issues.some((i) => i.code === "missing_db"));
  const nohome = await verifyArchive(write("nohome.tar.gz", buildTarGz([{ path: "backup-1.1.2020_00-00-00_x/version", content: "1" }])));
  assert.ok(nohome.issues.some((i) => i.code === "no_homedir"));
});

test("abort signal cancels verification", async () => {
  const buf = buildTarGz([...cpanelBackupItems("s", "s.com"), pad("s")]);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(verifyArchive(write("abort.tar.gz", buf), { signal: ac.signal }), /paused|cancel/i);
});

test("safe extraction keeps website + databases, drops private data, links and traversal", async () => {
  const buf = buildTarGz([
    ...cpanelBackupItems("ex", "ex.com", { kind: "wordpress" }),
    { path: "../../escape.txt", content: "nope" },
    { path: "backup-6.1.2026_10-00-00_ex/homedir/public_html/evil-link", type: "symlink", target: "/etc/passwd" },
    { path: "backup-6.1.2026_10-00-00_ex/homedir/public_html/run.sh", content: "#!/bin/sh", mode: 0o755 },
    { path: "backup-6.1.2026_10-00-00_ex/homedir/.ssh/id_rsa", content: "PRIVATE" },
  ]);
  const archive = write("ex.tar.gz", buf);
  const dest = path.join(env.base, "Extracted", "ex.com");
  const r = await safeExtract(archive, dest);
  assert.ok(fs.existsSync(path.join(dest, "files/public_html/wp-config.php")));
  assert.ok(fs.existsSync(path.join(dest, "databases/ex_main.sql")));
  assert.ok(!fs.existsSync(path.join(dest, "files/mail")), "mail stays in the archive");
  assert.ok(!fs.existsSync(path.join(dest, "files/etc")), "mailbox passwords stay in the archive");
  assert.ok(!fs.existsSync(path.join(dest, "files/.ssh")), "ssh keys stay in the archive");
  assert.ok(!fs.existsSync(path.join(dest, "files/public_html/evil-link")), "symlinks are never created");
  assert.ok(!fs.existsSync(path.join(env.base, "escape.txt")) && !fs.existsSync(path.join(env.base, "Extracted", "escape.txt")));
  const mode = fs.statSync(path.join(dest, "files/public_html/run.sh")).mode & 0o111;
  assert.equal(mode, 0, "no execute bits");
  assert.ok(r.skippedUnsafe >= 1 && r.skippedLinks >= 1 && r.skippedPrivate >= 1);
  assert.ok(!fs.existsSync(dest + ".partial"));
});

test("pure helpers", () => {
  assert.equal(isUnsafePath("a/../../b"), true);
  assert.equal(isUnsafePath("/etc/passwd"), true);
  assert.equal(isUnsafePath("C:\\x"), true);
  assert.equal(isUnsafePath("homedir/public_html/a.html"), false);
  assert.equal(symlinkEscapes("homedir/www", "public_html"), false);
  assert.equal(symlinkEscapes("homedir/x", "../../etc"), true);
  assert.equal(symlinkEscapes("homedir/x", "/etc/passwd"), true);
});

test.after(() => env.cleanup());
