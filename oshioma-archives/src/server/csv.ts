import { parse } from "csv-parse/sync";
import type { ImportPreview } from "../shared/types.js";
import { parseSize, parseWhmDate } from "../shared/units.js";
import { getDb, now, logEvent } from "./db.js";

type Field = "domain" | "username" | "ip" | "created" | "diskUsed" | "quota" | "suspended" | "plan" | "owner";

// Header aliases, compared after lower-casing and stripping non-alphanumerics.
const ALIASES: Record<Field, string[]> = {
  domain: ["domain", "domainname", "maindomain", "primarydomain"],
  username: ["user", "username", "cpanelusername", "cpaneluser", "login", "account", "accountname"],
  ip: ["ip", "ipaddress", "ipv4", "ipv4address", "dedicatedip"],
  created: ["startdate", "setupdate", "creationdate", "created", "datecreated", "createdon", "unixstartdate", "setup"],
  diskUsed: ["diskused", "diskusage", "used", "storageused", "diskspaceused", "disk", "usage"],
  quota: ["disklimit", "quota", "diskquota", "storagequota", "limit", "diskspacelimit", "diskspacequota"],
  suspended: ["suspended", "suspendstatus", "suspensionstatus", "issuspended", "status"],
  plan: ["plan", "package", "packagename"],
  owner: ["owner", "reseller", "createdby"],
};

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");

const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/i;
const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z0-9-]{2,}$/i;

function truthySuspended(v: string): boolean {
  const s = v.trim().toLowerCase();
  if (!s) return false;
  if (["1", "yes", "y", "true", "suspended"].includes(s)) return true;
  if (s.startsWith("suspended")) return true;
  return false;
}

export function previewCsv(text: string): ImportPreview {
  const errors: string[] = [];
  const warnings: string[] = [];
  let records: string[][];
  try {
    records = parse(text, { bom: true, relax_column_count: true, skip_empty_lines: true, trim: true }) as string[][];
  } catch (e) {
    return { rows: [], mapping: {}, unmappedHeaders: [], warnings, errors: [`Could not read CSV: ${(e as Error).message}`] };
  }
  if (records.length < 2) {
    return { rows: [], mapping: {}, unmappedHeaders: [], warnings, errors: ["The CSV needs a header row and at least one account."] };
  }

  const headers = records[0];
  const mapping: Record<string, string | null> = {};
  const index: Partial<Record<Field, number>> = {};
  for (const field of Object.keys(ALIASES) as Field[]) {
    // Exact alias match first, in alias priority order.
    let found = -1;
    for (const alias of ALIASES[field]) {
      found = headers.findIndex((h, i) => norm(h) === alias && !Object.values(index).includes(i));
      if (found >= 0) break;
    }
    if (found >= 0) index[field] = found;
    mapping[field] = found >= 0 ? headers[found] : null;
  }
  const used = new Set(Object.values(index));
  const unmappedHeaders = headers.filter((_, i) => !used.has(i));

  if (index.username === undefined) errors.push("No cPanel username column found (expected a header like 'User' or 'Username').");
  if (index.domain === undefined) errors.push("No domain column found (expected a header like 'Domain').");
  if (errors.length) return { rows: [], mapping, unmappedHeaders, warnings, errors };

  const rows: ImportPreview["rows"] = [];
  const seen = new Set<string>();
  records.slice(1).forEach((rec, i) => {
    const line = i + 2;
    const get = (f: Field) => (index[f] !== undefined ? (rec[index[f]!] ?? "").trim() : "");
    const username = get("username").toLowerCase();
    const domain = get("domain").toLowerCase().replace(/^www\./, "");
    if (!username && !domain) return;
    if (!USERNAME_RE.test(username)) {
      warnings.push(`Line ${line}: skipped, '${username}' is not a valid cPanel username.`);
      return;
    }
    if (!DOMAIN_RE.test(domain)) warnings.push(`Line ${line}: '${domain}' does not look like a domain; imported anyway.`);
    if (seen.has(username)) {
      warnings.push(`Line ${line}: duplicate username '${username}' skipped.`);
      return;
    }
    seen.add(username);
    const createdRaw = get("created") || null;
    const createdAt = parseWhmDate(createdRaw);
    if (createdRaw && !createdAt) warnings.push(`Line ${line}: could not read the date '${createdRaw}'.`);
    const usedRaw = get("diskUsed");
    const diskUsedBytes = parseSize(usedRaw);
    if (usedRaw && diskUsedBytes === null) warnings.push(`Line ${line}: could not read the disk used value '${usedRaw}'.`);
    rows.push({
      username,
      domain,
      ip: get("ip") || null,
      createdAt,
      createdRaw,
      diskUsedBytes,
      diskQuotaBytes: parseSize(get("quota")),
      suspended: truthySuspended(get("suspended")),
      plan: get("plan") || null,
      owner: get("owner") || null,
    });
  });
  if (!rows.length) errors.push("No valid account rows were found.");
  return { rows, mapping, unmappedHeaders, warnings, errors };
}

/** Insert new accounts and refresh details of existing ones. Never resets backup progress. */
export function commitImport(preview: ImportPreview): { inserted: number; updated: number } {
  const db = getDb();
  let inserted = 0;
  let updated = 0;
  const find = db.prepare("SELECT id FROM accounts WHERE username = ?");
  const ins = db.prepare(`INSERT INTO accounts
    (username, domain, ip, created_at, created_raw, disk_used_bytes, disk_quota_bytes, suspended, plan, owner, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const upd = db.prepare(`UPDATE accounts SET domain = ?, ip = ?, created_at = ?, created_raw = ?, disk_used_bytes = ?,
    disk_quota_bytes = ?, suspended = ?, plan = ?, owner = ?, updated_at = ? WHERE id = ?`);
  db.exec("BEGIN");
  try {
    for (const r of preview.rows) {
      const existing = find.get(r.username) as { id: number } | undefined;
      const vals = [
        r.domain, r.ip, r.createdAt, r.createdRaw, r.diskUsedBytes, r.diskQuotaBytes, r.suspended ? 1 : 0, r.plan, r.owner, now(),
      ] as const;
      if (existing) {
        upd.run(...vals, existing.id);
        updated++;
      } else {
        ins.run(r.username, ...vals);
        inserted++;
      }
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  logEvent(null, "info", `Imported WHM account list: ${inserted} new, ${updated} updated.`);
  return { inserted, updated };
}
