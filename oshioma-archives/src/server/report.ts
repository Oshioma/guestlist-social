import fs from "node:fs";
import path from "node:path";
import { APP_VERSION, DIRS } from "./config.js";
import { archivesForAccount, listAccounts, logEvent } from "./db.js";
import { computeSummary, isFailed, isVerified } from "./stats.js";
import { formatBytes } from "../shared/units.js";
import type { Account, ArchiveRecord } from "../shared/types.js";

const HOSTGATOR_NS = /hostgator|websitewelcome|hostgator\.com|gator\d*\.|ns\d*\.hostgator/i;

interface ReportRow {
  account: Account;
  archive: ArchiveRecord | null;
  location: string | null;
  missing: string[];
  investigate: string[];
  recovery: string;
}

function latestGoodArchive(accountId: number): ArchiveRecord | null {
  const all = archivesForAccount(accountId);
  return all.find((a) => a.status === "verified") ?? all.find((a) => a.status === "warning") ?? all[0] ?? null;
}

export function buildReportData() {
  const accounts = listAccounts();
  const rows: ReportRow[] = accounts.map((account) => {
    const archive = latestGoodArchive(account.id);
    const inv = archive?.inventory ?? null;
    const missing: string[] = [];
    if (inv) {
      if (!inv.components.website) missing.push("website files");
      if (!inv.components.databases) missing.push("databases");
      if (!inv.components.email) missing.push("email");
      if (!inv.components.config) missing.push("configuration");
    }
    const investigate: string[] = [];
    if (!archive) investigate.push("No archive downloaded yet");
    if (isFailed(account)) investigate.push(account.lastError ?? "Failed");
    if (account.backupStatus === "needs_check" || account.backupStatus === "generation_started")
      investigate.push("Backup state uncertain — check cPanel before retrying");
    if (archive?.issues.some((i) => i.severity !== "info"))
      investigate.push(...archive.issues.filter((i) => i.severity !== "info").map((i) => i.message));
    if (account.suspended) investigate.push("Account is suspended");
    if (account.quotaState === "over") investigate.push("Over disk quota — backup may be incomplete");
    else if (account.quotaState === "near") investigate.push("Near disk quota");
    const unique = [...new Set(investigate)];
    investigate.length = 0;
    investigate.push(...unique);
    const recovery = !archive
      ? "Not backed up"
      : archive.status === "failed"
        ? "Archive failed integrity checks — not recoverable from this file"
        : "Archive integrity verified · restoration not yet tested";
    return {
      account,
      archive,
      location: archive ? path.join(DIRS.root, archive.relPath) : null,
      missing,
      investigate,
      recovery,
    };
  });

  // Pre-cancellation checklist
  const email: { domain: string; accounts: string[]; messages: number }[] = [];
  const dns: { domain: string; note: string }[] = [];
  for (const r of rows) {
    const inv = r.archive?.inventory;
    if (!inv) continue;
    if (inv.email.accounts.length || inv.email.totalMessages) {
      email.push({ domain: r.account.domain, accounts: inv.email.accounts, messages: inv.email.totalMessages });
    }
    for (const zone of inv.dns.zones) {
      const ns = inv.dns.ns.filter((n) => n.zone === zone).map((n) => n.host);
      const mx = inv.dns.mx.filter((m) => m.zone === zone).map((m) => m.host);
      if (ns.some((h) => HOSTGATOR_NS.test(h))) dns.push({ domain: zone, note: `Nameservers point to HostGator (${ns.join(", ")}). Move DNS before cancelling or the domain stops resolving.` });
      const localMx = mx.filter((h) => h === zone || h.endsWith(`.${zone}`));
      if (localMx.length) dns.push({ domain: zone, note: `Mail (MX ${localMx.join(", ")}) is delivered to this HostGator server. Arrange new email hosting first.` });
      const ips = inv.dns.a.filter((a) => a.zone === zone && r.account.ip && a.ip === r.account.ip);
      if (ips.length) dns.push({ domain: zone, note: `Website A record(s) point at the HostGator IP ${r.account.ip}.` });
    }
    for (const d of [...inv.domains.addon, ...inv.domains.parked]) {
      dns.push({ domain: d, note: `Addon/parked domain on ${r.account.domain} — check where its DNS and registration live.` });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    app: `Oshioma Archives ${APP_VERSION}`,
    summary: computeSummary(),
    rows,
    checklist: {
      email,
      dns,
      investigate: rows.filter((r) => r.investigate.length).map((r) => ({ domain: r.account.domain, username: r.account.username, reasons: r.investigate })),
      notBackedUp: rows.filter((r) => !isVerified(r.account)).map((r) => r.account.domain),
    },
  };
}

const h = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const yn = (v: boolean | null) => (v === null ? "—" : v ? "✔" : "✘");

function toCsv(data: ReturnType<typeof buildReportData>): string {
  const cols = [
    "domain", "username", "created", "disk_used", "suspended", "backup_status", "download_status", "verify_status",
    "archive_file", "archive_size", "sha256", "gzip_ok", "tar_ok", "checksum_ok", "website_files", "databases",
    "email_accounts", "email_messages", "missing", "recovery_status", "investigate", "location",
  ];
  const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [cols.join(",")];
  for (const r of data.rows) {
    const a = r.archive;
    const inv = a?.inventory;
    lines.push(
      [
        r.account.domain, r.account.username, r.account.createdAt, r.account.diskUsedBytes, r.account.suspended,
        r.account.backupStatus, r.account.downloadStatus, r.account.verifyStatus, a?.fileName, a?.sizeBytes, a?.sha256,
        a?.gzipOk, a?.tarOk, a?.checksumOk, inv?.website.files, inv?.databases.map((d) => d.name).join(" "),
        inv?.email.accounts.length, inv?.email.totalMessages, r.missing.join("; "), r.recovery, r.investigate.join("; "), r.location,
      ].map(q).join(","),
    );
  }
  return lines.join("\n") + "\n";
}

function groupDns(items: { domain: string; note: string }[]): [string, string[]][] {
  const m = new Map<string, string[]>();
  for (const i of items) m.set(i.domain, [...(m.get(i.domain) ?? []), i.note]);
  return [...m.entries()];
}

function toHtml(data: ReturnType<typeof buildReportData>): string {
  const s = data.summary;
  const rowsHtml = data.rows
    .map((r) => {
      const a = r.archive;
      const inv = a?.inventory;
      const cls = !a ? "pending" : a.status;
      return `<tr class="${cls}">
        <td><strong>${h(r.account.domain)}</strong><br><span class="muted">${h(r.account.username)} · ${h(r.account.createdAt ?? "")}</span></td>
        <td>${h(formatBytes(r.account.diskUsedBytes))}</td>
        <td>${a ? `${h(a.fileName)}<br><span class="muted mono">${h(a.sha256?.slice(0, 16) ?? "")}…</span>` : '<span class="muted">—</span>'}</td>
        <td class="c">${yn(a?.gzipOk ?? null)}</td><td class="c">${yn(a?.tarOk ?? null)}</td><td class="c">${yn(a?.checksumOk ?? null)}</td>
        <td>${inv ? `${inv.website.files.toLocaleString()} files · ${inv.databases.length} DB · ${inv.email.totalMessages.toLocaleString()} msgs` : "—"}${inv?.techHints.length ? `<br><span class="muted">${h(inv.techHints.join(", "))}</span>` : ""}</td>
        <td>${r.missing.length ? h(r.missing.join(", ")) : a ? "None" : "—"}</td>
        <td>${h(r.recovery)}</td>
      </tr>`;
    })
    .join("");
  const list = (items: string[]) => (items.length ? `<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>` : "<p class='muted'>Nothing found.</p>");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Oshioma Archives — Completion Report</title>
<style>
body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d1b18;margin:40px;background:#faf8f4}
h1{font-size:28px;margin:0}h2{margin-top:36px;border-bottom:1px solid #e5dfd3;padding-bottom:6px}
.muted{color:#8a8173}.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:20px 0}
.card{background:#fff;border:1px solid #e9e3d8;border-radius:12px;padding:14px}.card b{display:block;font-size:22px}
table{border-collapse:collapse;width:100%;background:#fff;font-size:13px}th,td{border-bottom:1px solid #eee7da;padding:8px;vertical-align:top;text-align:left}
th{background:#f3eee5;font-weight:600}.c{text-align:center}tr.failed td{background:#fdf0ee}tr.warning td{background:#fffaf0}tr.pending td{color:#8a8173}
.note{background:#fff;border-left:4px solid #c8902e;padding:12px 16px;border-radius:6px}
@media print{body{margin:12px;background:#fff}}
</style></head><body>
<h1>Oshioma Archives — Completion Report</h1>
<p class="muted">Generated ${h(new Date(data.generatedAt).toLocaleString())} · ${h(data.app)} · Archive root: ${h(s.storage.archiveRoot)}</p>
<div class="cards">
<div class="card"><span class="muted">Websites</span><b>${s.totalWebsites}</b></div>
<div class="card"><span class="muted">Total storage</span><b>${h(formatBytes(s.totalStorageBytes))}</b></div>
<div class="card"><span class="muted">Downloaded</span><b>${s.backedUp}</b></div>
<div class="card"><span class="muted">Verified archives</span><b>${s.verified}</b></div>
<div class="card"><span class="muted">Warnings</span><b>${s.warnings}</b></div>
<div class="card"><span class="muted">Failed</span><b>${s.failed}</b></div>
<div class="card"><span class="muted">Pending</span><b>${s.pending}</b></div>
</div>
<p class="note"><strong>Archive integrity is not the same as a successful restoration.</strong> “Verified” means the file is a complete, readable gzip/tar archive whose SHA-256 matches the copy that was made, and its contents were inventoried. No website in this report has yet been restored and tested.</p>
<h2>Every account</h2>
<table><thead><tr><th>Account</th><th>Disk used</th><th>Archive</th><th>Gzip</th><th>Tar</th><th>SHA-256</th><th>Contents</th><th>Not present</th><th>Recovery status</th></tr></thead><tbody>${rowsHtml}</tbody></table>
<h2>Before cancelling HostGator — checklist</h2>
<h3>Active email accounts</h3>
${list(data.checklist.email.map((e) => `<strong>${h(e.domain)}</strong>: ${e.accounts.length ? h(e.accounts.join(", ")) : "default mailbox only"} · ${e.messages.toLocaleString()} stored message(s)`))}
<h3>DNS dependencies</h3>
${list(groupDns(data.checklist.dns).map(([d, notes]) => `<strong>${h(d)}</strong><ul>${notes.map((n) => `<li>${h(n)}</li>`).join("")}</ul>`))}
<h3>Websites that need investigation</h3>
${list(data.checklist.investigate.map((i) => `<strong>${h(i.domain)}</strong> (${h(i.username)}): ${h(i.reasons.join(" · "))}`))}
<h3>Not yet safely archived</h3>
${list(data.checklist.notBackedUp.map(h))}
<p class="muted" style="margin-top:40px">Archive paths, file sizes and full SHA-256 checksums are in the accompanying CSV and JSON reports.</p>
</body></html>`;
}

export function generateReport(): { html: string; csv: string; json: string } {
  const data = buildReportData();
  fs.mkdirSync(DIRS.reports, { recursive: true });
  const stamp = data.generatedAt.replace(/[:]/g, "-").replace(/\..+$/, "");
  const base = `completion-report-${stamp}`;
  const files = {
    html: `${base}.html`,
    csv: `${base}.csv`,
    json: `${base}.json`,
  };
  fs.writeFileSync(path.join(DIRS.reports, files.html), toHtml(data));
  fs.writeFileSync(path.join(DIRS.reports, files.csv), toCsv(data));
  fs.writeFileSync(path.join(DIRS.reports, files.json), JSON.stringify(data, null, 2));
  logEvent(null, "info", `Completion report saved to Reports/${files.html}`);
  return files;
}

export function listReports(): { name: string; sizeBytes: number; createdAt: string }[] {
  if (!fs.existsSync(DIRS.reports)) return [];
  return fs
    .readdirSync(DIRS.reports)
    .filter((f) => /^completion-report-.*\.(html|csv|json)$/.test(f))
    .map((name) => {
      const st = fs.statSync(path.join(DIRS.reports, name));
      return { name, sizeBytes: st.size, createdAt: st.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
