// Creates ./demo-data with a simulated WHM account export and sample cPanel backups,
// including deliberately broken and malicious archives, so every part of the app can be
// tried without touching real hosting.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { buildTarGz, cpanelBackupItems, type TarItem } from "./lib/tarbuilder.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "demo-data");
const downloads = path.join(root, "Downloads");
const archiveRoot = path.join(root, "Oshioma Archives");

if (process.argv.includes("--reset")) fs.rmSync(root, { recursive: true, force: true });
if (fs.existsSync(path.join(archiveRoot, "Database"))) {
  console.log("Demo data already exists (run `npx tsx scripts/seed-demo.ts --reset` to start over).");
  process.exit(0);
}
fs.mkdirSync(downloads, { recursive: true });

const accounts = [
  { user: "oshi2003", domain: "oshioma-studio.com", created: "Mar 02 2003", used: "184M", quota: "500M", kind: "static" as const, year: 2003 },
  { user: "flashfol", domain: "flashfolio.net", created: "06 Jul 21 14:02", used: "92M", quota: "250M", kind: "flash" as const, year: 2006 },
  { user: "artblog", domain: "oshi-art.com", created: "2009-11-15", used: "1.4G", quota: "1.5G", kind: "wordpress" as const, year: 2009 },
  { user: "lagosev", domain: "lagos-events.org", created: "Feb 10 2011", used: "640M", quota: "unlimited", kind: "joomla" as const, year: 2011 },
  { user: "ideas", domain: "bigideas-lab.com", created: "2013-05-01", used: "2,048 MB", quota: "2000M", kind: "php" as const, year: 2013 },
  { user: "oldnews", domain: "old-newsletter.com", created: "Jan 14 2008", used: "35M", quota: "100M", kind: "static" as const, year: 2008, nested: true },
  { user: "brokenx", domain: "broken-download.com", created: "2015-08-20", used: "300M", quota: "1000M", corrupt: "truncated" as const },
  { user: "sneaky", domain: "sneaky-archive.com", created: "2016-02-02", used: "12M", quota: "100M", corrupt: "traversal" as const },
  { user: "mailonly", domain: "family-mail.net", created: "2010-04-04", used: "4.2G", quota: "5G", kind: "mailonly" as const, year: 2010 },
  { user: "drupalco", domain: "community-drupal.org", created: "2012-09-09", used: "780M", quota: "1G", kind: "drupal" as const, year: 2012 },
  { user: "parked1", domain: "future-project.com", created: "2019-01-01", used: "2M", quota: "100M", suspended: true },
  { user: "portfol", domain: "portfolio-2021.com", created: "2021-06-30", used: "220M", quota: "1G" },
];

const csv = [
  "Domain,IP Address,User Name,Contact Email,Setup Date,Partition,Quota,Disk Used,Package,Theme,Owner,Suspended",
  ...accounts.map(
    (a) => `${a.domain},192.0.2.10,${a.user},,"${a.created}",home,"${a.quota}","${a.used}",reseller_basic,jupiter,oshioma,${a.suspended ? "1" : "0"}`,
  ),
].join("\n");
fs.writeFileSync(path.join(root, "whm-list-accounts.csv"), csv + "\n");

// Pad archives with incompressible bytes so they look like real (non-tiny) backups.
const padding = (user: string): TarItem => ({
  path: `backup-6.1.2026_10-00-00_${user}/homedir/public_html/images/hero.jpg`,
  content: crypto.randomBytes(80 * 1024),
});

for (const a of accounts) {
  if (a.suspended || a.user === "portfol") continue; // not downloaded yet
  const file = path.join(downloads, `backup-6.1.2026_10-00-00_${a.user}.tar.gz`);
  if (a.corrupt === "truncated") {
    const good = buildTarGz([...cpanelBackupItems(a.user, a.domain), padding(a.user)]);
    fs.writeFileSync(file, good.subarray(0, Math.floor(good.length * 0.6)));
  } else if (a.corrupt === "traversal") {
    fs.writeFileSync(
      file,
      buildTarGz([
        ...cpanelBackupItems(a.user, a.domain),
        padding(a.user),
        { path: "../../../../Users/Shared/evil.sh", content: "#!/bin/sh\necho pwned" },
        { path: `backup-6.1.2026_10-00-00_${a.user}/homedir/public_html/link`, type: "symlink", target: "/etc/passwd" },
      ]),
    );
  } else {
    const items = cpanelBackupItems(a.user, a.domain, { kind: a.kind, year: a.year, nestedHomedir: a.nested });
    if (a.kind !== "mailonly") items.push(padding(a.user));
    fs.writeFileSync(file, buildTarGz(items));
  }
}
// A stray file that matches no account, to demonstrate manual assignment.
fs.writeFileSync(
  path.join(downloads, "backup-6.1.2026_10-00-00_unknownx.tar.gz"),
  zlib.gzipSync(Buffer.from("")),
);

console.log(`Demo data created in ${root}`);
console.log(`  • Import ${path.join(root, "whm-list-accounts.csv")} on the Import page.`);
console.log(`  • Sample backups are in ${downloads} (the demo's watch folder).`);
