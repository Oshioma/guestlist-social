// DNS operations for Stage 8b (pure): what a DNS snapshot looks up, how a
// nameserver move is planned and checked, conflicts between the records a
// website needs and what is already there, and redirect plans.
//
// Public DNS cannot list every record in a zone (no zone transfer), so a
// snapshot looks up the names that matter: the apex, www, mail and the usual
// email/verification names, plus every name Magic itself asked for. The plan
// says so plainly, and asks the person to compare with their DNS host's list.

import { apexDomain, isEmailRecord, missingRecords, normalizeHostname, type DnsRecord } from "./domains";

export type SnapshotType = "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "CAA" | "NS";

/** Relative names checked in every snapshot ("" is the apex). */
export const SNAPSHOT_NAMES: readonly string[] = [
  "",
  "www",
  "mail",
  "send",
  "_dmarc",
  "autodiscover",
  "resend._domainkey",
  "google._domainkey",
  "selector1._domainkey",
  "selector2._domainkey",
  "k1._domainkey",
  "default._domainkey",
  "s1._domainkey",
  "s2._domainkey",
  "mandrill._domainkey",
  "_vercel",
];

const APEX_TYPES: SnapshotType[] = ["A", "AAAA", "MX", "TXT", "CAA", "NS"];
const SUB_TYPES: SnapshotType[] = ["CNAME", "A", "AAAA", "MX", "TXT"];
const UNDERSCORE_TYPES: SnapshotType[] = ["CNAME", "TXT"];

export function snapshotQueries(apex: string, extraNames: readonly string[] = []): { name: string; fqdn: string; type: SnapshotType }[] {
  const names = new Set<string>(SNAPSHOT_NAMES);
  for (const n of extraNames) {
    const rel = relName(n, apex);
    if (rel !== null && rel.length <= 100) names.add(rel);
  }
  const out: { name: string; fqdn: string; type: SnapshotType }[] = [];
  for (const name of names) {
    const fqdn = name ? `${name}.${apex}` : apex;
    const types = !name ? APEX_TYPES : name.split(".").some((l) => l.startsWith("_")) ? UNDERSCORE_TYPES : SUB_TYPES;
    for (const type of types) out.push({ name, fqdn, type });
  }
  return out;
}

/** A name relative to the apex ("" for the apex itself), or null if it's outside the zone. */
export function relName(name: string, apex: string): string | null {
  const n = name.toLowerCase().replace(/\.$/, "");
  if (n === "" || n === "@" || n === apex) return "";
  if (n.endsWith(`.${apex}`)) return n.slice(0, -(apex.length + 1));
  if (!n.includes(".") || n.startsWith("_")) return n; // already relative
  return null;
}

/**
 * Turn DoH answers into records. MX data comes back as "10 mx.example.com";
 * CNAME answers for a name mean no other record type exists there.
 */
export function recordsFromAnswers(name: string, type: SnapshotType, values: readonly string[]): DnsRecord[] {
  const out: DnsRecord[] = [];
  for (const raw of values) {
    const v = raw.trim().replace(/\.$/, "");
    if (!v) continue;
    if (type === "MX") {
      const m = /^(\d+)\s+(.+)$/.exec(v);
      if (m) out.push({ type, name, value: m[2].replace(/\.$/, "").toLowerCase(), priority: Number(m[1]) });
      continue;
    }
    out.push({ type, name, value: type === "TXT" ? v : v.toLowerCase() });
  }
  return out;
}

/**
 * A name with a CNAME can't have other records: an A/TXT lookup there follows
 * the CNAME and returns the target's records, which must not be copied.
 */
export function dropCnameShadows(records: readonly DnsRecord[]): DnsRecord[] {
  const aliased = new Set(records.filter((r) => r.type === "CNAME").map((r) => r.name));
  return records.filter((r) => r.type === "CNAME" || !aliased.has(r.name));
}

export function dedupeRecords(records: readonly DnsRecord[]): DnsRecord[] {
  const seen = new Set<string>();
  const out: DnsRecord[] = [];
  for (const r of records) {
    const k = `${r.type}|${r.name}|${r.value}|${r.priority ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

// ── Nameserver move ─────────────────────────────────────────────────────────

export type MigrationPlan = {
  apex: string;
  /** Records to create on Vercel DNS before the nameservers change. */
  copy: DnsRecord[];
  /** Records Magic won't copy (NS at the apex belongs to the new host; Vercel provides its own). */
  skipped: { record: DnsRecord; reason: string }[];
  /** Email records in the copy list: losing these breaks email. */
  emailRecords: number;
  warnings: string[];
};

const VERCEL_TYPES = new Set(["A", "AAAA", "ALIAS", "CAA", "CNAME", "MX", "SRV", "TXT", "NS"]);

export function planMigration(apex: string, snapshot: readonly DnsRecord[], opts: { connectedNames?: readonly string[] } = {}): MigrationPlan {
  const copy: DnsRecord[] = [];
  const skipped: MigrationPlan["skipped"] = [];
  const connected = new Set(opts.connectedNames ?? []);
  for (const r of dedupeRecords(snapshot)) {
    if (r.type === "NS" && r.name === "") skipped.push({ record: r, reason: "The apex nameservers become Vercel's after the move." });
    else if (connected.has(r.name) && ADDRESS_TYPES.includes(r.type)) skipped.push({ record: r, reason: "This address is connected to your website, so Vercel answers for it automatically once DNS is on Vercel." });
    else if (!VERCEL_TYPES.has(r.type)) skipped.push({ record: r, reason: `Vercel DNS doesn't support ${r.type} records.` });
    else copy.push(r);
  }
  const warnings = [
    "Public DNS can't list every record. Compare this list with your current DNS host's record list and tell Magic about anything missing before you change nameservers.",
    "Nothing changes for visitors until you switch the nameservers at your registrar. Until then, the records on Vercel are a prepared copy.",
  ];
  const emailRecords = copy.filter(isEmailRecord).length;
  if (emailRecords) warnings.push(`${emailRecords} email record${emailRecords === 1 ? "" : "s"} (MX/SPF/DKIM/DMARC) will be copied. If any is missing after the move, email stops arriving.`);
  return { apex, copy, skipped, emailRecords, warnings };
}

/** After the move: which snapshot records public DNS no longer serves. Critical ones block "done". */
export function migrationGaps(snapshot: readonly DnsRecord[], now: readonly DnsRecord[]): { missing: DnsRecord[]; critical: DnsRecord[] } {
  const relevant = snapshot.filter((r) => !(r.type === "NS" && r.name === ""));
  const missing = missingRecords(relevant, now);
  const critical = missing.filter((r) => isEmailRecord(r) || ["MX", "TXT", "CNAME", "CAA", "SRV"].includes(r.type));
  return { missing, critical };
}

/** The body Vercel's create-record endpoint takes for one record. */
export function vercelRecordBody(r: DnsRecord): Record<string, unknown> {
  const base: Record<string, unknown> = { name: r.name, type: r.type, ttl: Math.max(60, r.ttl ?? 300), comment: "Copied by Magic Setup" };
  if (r.type === "MX") return { ...base, value: r.value, mxPriority: r.priority ?? 10 };
  return { ...base, value: r.value };
}

export function sameRecord(a: Pick<DnsRecord, "type" | "name" | "value">, b: Pick<DnsRecord, "type" | "name" | "value">): boolean {
  const norm = (v: string) => v.trim().replace(/\.$/, "").replace(/^"|"$/g, "").toLowerCase();
  return a.type.toUpperCase() === b.type.toUpperCase() && a.name.toLowerCase() === b.name.toLowerCase() && norm(a.value) === norm(b.value);
}

// ── Conflicts (record replacement) ──────────────────────────────────────────

export type ZoneRecord = { id: string; name: string; type: string; value: string };
export type Conflict = { existing: ZoneRecord; wanted: { type: "A" | "CNAME"; name: string; value: string }; fqdn: string };

const ADDRESS_TYPES = ["A", "AAAA", "ALIAS", "CNAME"];

/** Address records Magic needs that clash with a different existing address record at the same name. */
export function findConflicts(zone: readonly ZoneRecord[], wanted: readonly { type: "A" | "CNAME"; name: string; value: string; fqdn: string }[]): Conflict[] {
  const out: Conflict[] = [];
  for (const w of wanted) {
    const clashes = zone.filter((r) => r.name === w.name && ADDRESS_TYPES.includes(r.type.toUpperCase()));
    if (!clashes.length || clashes.some((c) => sameRecord(c, w))) continue;
    // Replace one record; extra A/AAAA at the same name must go too (or the old address keeps answering).
    for (const c of clashes) out.push({ existing: c, wanted: { type: w.type, name: w.name, value: w.value }, fqdn: w.fqdn });
  }
  return out;
}

// ── Redirects ───────────────────────────────────────────────────────────────

export type RedirectPlanItem = { host: string; redirect: string | null; code: 301 | 302 | 307 | 308 | null };

/**
 * www ↔ apex: the chosen primary serves the site, the other redirects to it.
 * Only hosts that are connected to the website are allowed.
 */
export function canonicalRedirects(connected: readonly string[], primary: string, code: 301 | 308 = 308): RedirectPlanItem[] {
  const p = normalizeHostname(primary);
  if (!p || !connected.includes(p)) throw new Error("The main address must be one of the website's connected domains.");
  const apex = apexDomain(p);
  const other = p === apex ? `www.${apex}` : apex;
  const items: RedirectPlanItem[] = [{ host: p, redirect: null, code: null }];
  if (connected.includes(other)) items.push({ host: other, redirect: p, code });
  return items;
}
