// DNS changes for Magic Setup (Stage 8b): snapshots, an optional move to
// Vercel DNS, replacing conflicting records, and www ↔ apex redirects.
//
//   planNameserverMove   snapshot the domain's records from public DNS
//                        (pre_migration), plan what must be copied to Vercel
//                        DNS, and, once the nameservers have moved, compare
//                        what public DNS serves with the snapshot.
//   requestDnsZonePrep   approval to add the domain to Vercel DNS and copy the
//                        snapshot's records there. The nameserver switch itself
//                        stays with the person, at their registrar.
//   requestRecordFix     approval to replace address records on Vercel DNS
//                        that block the website (a pre-change snapshot first;
//                        the run checks nothing changed since).
//   requestRedirects     approval to choose the main address; the other one
//                        redirects to it (308 by default).
//
// Every query is scoped by account_id; magic_dns_snapshots / magic_domains
// are service-role written. Records are only read from public DNS (fixed
// resolver) or Vercel's API (fixed host).

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { vercelRequest, VercelApiError } from "../providers/vercel/api";
import type { DomainInstruction } from "../providers/vercel/domains";
import { apexDomain, normalizeHostname, usesVercelNameservers, type DnsRecord } from "../domains";
import {
  canonicalRedirects,
  dedupeRecords,
  dropCnameShadows,
  findConflicts,
  migrationGaps,
  planMigration,
  recordsFromAnswers,
  relName,
  sameRecord,
  snapshotQueries,
  vercelRecordBody,
  type Conflict,
  type MigrationPlan,
  type RedirectPlanItem,
  type ZoneRecord,
} from "../dns-ops";
import { resolveAt, resolveRecords } from "../dns/detect";
import { hostingTarget, vercelToMagicError } from "./vercel";
import { requestApproval, type ApprovalRow } from "./approvals";
import { audit } from "./audit";
import { MagicError, getProject, type Actor } from "./projects";
import { safeErrorMessage } from "../redact";

const SNAPSHOT_FRESH_MS = 24 * 3600_000;
const MAX_COPY = 100;

type Target = NonNullable<Awaited<ReturnType<typeof hostingTarget>>>;
type DomainRowLite = { id: string; hostname: string; is_canonical: boolean; redirect_to: string | null; workflow: string | null; instructions: unknown };

export type DnsSnapshotView = { id: string; reason: string; source: string; capturedAt: string; records: DnsRecord[] };

export type NameserverMovePlan = {
  apex: string;
  nameservers: string[];
  onVercelDns: boolean;
  snapshot: DnsSnapshotView | null;
  plan: MigrationPlan | null;
  /** Vercel's view of the domain, when the website is on Vercel. */
  zone: { inAccount: boolean; intendedNameservers: string[]; registeredWithVercel: boolean } | null;
  /** After the move: what public DNS no longer serves compared with the last pre-move snapshot. */
  check: { baselineAt: string; missing: DnsRecord[]; critical: DnsRecord[] } | null;
  limits: string[];
};

// ── Helpers ─────────────────────────────────────────────────────────────────

async function domainRows(actor: Actor, projectId: string): Promise<DomainRowLite[]> {
  const { data } = await createAdminClient()
    .from("magic_domains")
    .select("id, hostname, is_canonical, redirect_to, workflow, instructions")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .order("is_canonical", { ascending: false });
  return (data ?? []) as DomainRowLite[];
}

/** The apex the website's domains live under, and the row snapshots hang off. */
async function apexFor(actor: Actor, projectId: string): Promise<{ apex: string; rows: DomainRowLite[]; anchor: DomainRowLite }> {
  const rows = await domainRows(actor, projectId);
  const main = rows.find((r) => r.is_canonical) ?? rows[0];
  if (!main) throw new MagicError("validation", "Connect a domain to this website first (Domains page).");
  const apex = apexDomain(main.hostname);
  const anchor = rows.find((r) => r.hostname === apex) ?? main;
  return { apex, rows: rows.filter((r) => apexDomain(r.hostname) === apex), anchor };
}

function toView(r: { id: string; reason: string; source: string; captured_at: string; records: unknown }): DnsSnapshotView {
  return { id: r.id, reason: r.reason, source: r.source, capturedAt: r.captured_at, records: Array.isArray(r.records) ? (r.records as DnsRecord[]) : [] };
}

async function latestSnapshot(actor: Actor, domainId: string, reason: string): Promise<DnsSnapshotView | null> {
  const { data } = await createAdminClient()
    .from("magic_dns_snapshots")
    .select("id, reason, source, captured_at, records")
    .eq("account_id", actor.accountId)
    .eq("domain_id", domainId)
    .eq("reason", reason)
    .order("captured_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ? toView(data) : null;
}

async function saveSnapshot(actor: Actor, domainId: string, reason: "pre_migration" | "pre_change" | "post_change" | "scheduled", source: "public_dns" | "vercel_api", records: DnsRecord[]): Promise<DnsSnapshotView> {
  const { data, error } = await createAdminClient()
    .from("magic_dns_snapshots")
    .insert({ account_id: actor.accountId, domain_id: domainId, reason, source, records: records.slice(0, 500) })
    .select("id, reason, source, captured_at, records")
    .single();
  if (error || !data) throw new MagicError("internal", "Couldn't save the DNS snapshot.");
  return toView(data);
}

async function pool<T, R>(items: readonly T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    })
  );
  return out;
}

/** What public DNS answers for the names that matter. Lookups that fail are counted, not guessed. */
export async function publicRecords(apex: string, extraNames: readonly string[] = []): Promise<{ records: DnsRecord[]; failed: number }> {
  const queries = snapshotQueries(apex, extraNames);
  let failed = 0;
  const answers = await pool(queries, 8, async (q) => {
    try {
      const values = q.name ? await resolveAt(apex, q.name, q.type) : await resolveRecords(apex, q.type);
      return recordsFromAnswers(q.name, q.type, values);
    } catch {
      failed++;
      return [];
    }
  });
  return { records: dedupeRecords(dropCnameShadows(answers.flat())), failed };
}

/** Every record Vercel DNS holds for the apex (up to 500). */
async function zoneRecords(t: Target, apex: string): Promise<ZoneRecord[]> {
  const out: ZoneRecord[] = [];
  let until: number | null = null;
  for (let page = 0; page < 5; page++) {
    const q: string = `/v5/domains/${encodeURIComponent(apex)}/records?limit=100${until ? `&until=${until}` : ""}`;
    const res: { data: { records?: ZoneRecord[]; pagination?: { next?: number | null } } } = await vercelRequest(t.token, "GET", q, { teamId: t.teamId });
    const data = res.data;
    for (const r of data.records ?? []) out.push({ id: String(r.id), name: r.name ?? "", type: String(r.type).toUpperCase(), value: String(r.value ?? "") });
    until = data.pagination?.next ?? null;
    if (!until) break;
  }
  return out;
}

function zoneAsRecords(zone: readonly ZoneRecord[]): (DnsRecord & { id: string })[] {
  return zone.map((r) => ({ id: r.id, type: r.type, name: r.name, value: r.value }));
}

async function requireTarget(actor: Actor, projectId: string): Promise<Target> {
  const t = await hostingTarget(actor, projectId);
  if (!t) throw new MagicError("validation", "Put the website on Vercel first (Infrastructure → Hosting).");
  return t;
}

function assertWrite(actor: Actor) {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
}

type VDomainInfo = { domain?: { serviceType?: string; intendedNameservers?: string[]; nameservers?: string[]; boughtAt?: number | null } };

async function vercelDomainInfo(t: Target, apex: string): Promise<NameserverMovePlan["zone"]> {
  try {
    const got = await vercelRequest<VDomainInfo>(t.token, "GET", `/v5/domains/${encodeURIComponent(apex)}`, { teamId: t.teamId, allow: [404, 403] });
    if (got.status !== 200 || !got.data?.domain) return { inAccount: false, intendedNameservers: [], registeredWithVercel: false };
    const d = got.data.domain;
    return { inAccount: true, intendedNameservers: (d.intendedNameservers ?? []).filter((n) => typeof n === "string").slice(0, 8), registeredWithVercel: !!d.boughtAt };
  } catch {
    return null;
  }
}

// ── Nameserver move ─────────────────────────────────────────────────────────

/** Snapshot the domain's DNS and plan (or check) a move to Vercel DNS. Changes nothing outside Magic. */
export async function planNameserverMove(actor: Actor, projectId: string): Promise<NameserverMovePlan> {
  await getProject(actor, projectId);
  const { apex, rows, anchor } = await apexFor(actor, projectId);
  let nameservers: string[] = [];
  try {
    nameservers = await resolveRecords(apex, "NS");
  } catch {
    throw new MagicError("validation", "Couldn't look up the domain's nameservers just now. Try again in a minute.");
  }
  if (!nameservers.length) throw new MagicError("validation", `${apex} has no nameservers in public DNS. It may not be registered, or was registered in the last few hours.`);
  const onVercelDns = usesVercelNameservers(nameservers);

  const extra = rows.map((r) => r.hostname);
  for (const r of rows) for (const i of Array.isArray(r.instructions) ? (r.instructions as DomainInstruction[]) : []) if (i?.fqdn) extra.push(i.fqdn);
  const { records, failed } = await publicRecords(apex, extra);
  const snapshot = await saveSnapshot(actor, anchor.id, onVercelDns ? "post_change" : "pre_migration", "public_dns", records);
  const limits = [
    "Public DNS can't list every record in a domain. Magic looks up the names that matter (the domain itself, www, mail and the usual email and verification names, plus every name Magic set up). Compare with your DNS host's list before moving.",
  ];
  if (failed) limits.push(`${failed} lookup${failed === 1 ? "" : "s"} didn't answer, so the snapshot may be incomplete. Run it again before moving.`);

  const t = await hostingTarget(actor, projectId).catch(() => null);
  const zone = t ? await vercelDomainInfo(t, apex) : null;

  if (onVercelDns) {
    const baseline = await latestSnapshot(actor, anchor.id, "pre_migration");
    const check = baseline ? { baselineAt: baseline.capturedAt, ...migrationGaps(baseline.records, records) } : null;
    if (!baseline) limits.push("There's no snapshot from before the move, so Magic can't tell whether anything was lost.");
    return { apex, nameservers, onVercelDns, snapshot, plan: null, zone, check, limits };
  }
  const connectedNames = rows.map((r) => relName(r.hostname, apex)).filter((n): n is string => n !== null);
  return { apex, nameservers, onVercelDns, snapshot, plan: planMigration(apex, records, { connectedNames }), zone, check: null, limits };
}

/** Ask for approval to put the domain on Vercel DNS and copy its records there (nameservers stay as they are). */
export async function requestDnsZonePrep(actor: Actor, projectId: string): Promise<{ approval: ApprovalRow; reused: boolean; plan: MigrationPlan }> {
  assertWrite(actor);
  const t = await requireTarget(actor, projectId);
  const { apex, anchor } = await apexFor(actor, projectId);
  const latest = await latestSnapshot(actor, anchor.id, "pre_migration");
  const fresh = latest && Date.now() - new Date(latest.capturedAt).getTime() < SNAPSHOT_FRESH_MS ? latest : null;
  const planned = await planNameserverMove(actor, projectId);
  if (planned.onVercelDns) throw new MagicError("validation", `${apex} already uses Vercel's nameservers. Magic checks the records on the Domains page instead.`);
  const snap = planned.snapshot ?? fresh;
  if (!snap || !planned.plan) throw new MagicError("internal", "Couldn't snapshot the domain's records.");
  const plan = planned.plan;
  if (plan.copy.length > MAX_COPY) throw new MagicError("limit_reached", `This domain has more than ${MAX_COPY} records to copy. Move it in Vercel's dashboard instead.`);
  const { approval, reused } = await requestApproval(actor, {
    projectId,
    action: "vercel.prepare_dns_zone",
    risk: "medium",
    summary: `Prepare ${apex} on Vercel DNS (copy ${plan.copy.length} record${plan.copy.length === 1 ? "" : "s"})`,
    plan: {
      apex,
      connection_id: t.connectionId,
      snapshot_id: snap.id,
      records: plan.copy,
      skipped: plan.skipped.map((s) => ({ ...s.record, reason: s.reason })),
      steps: [
        `Add ${apex} to your Vercel account's DNS, if it isn't there already.`,
        `Create ${plan.copy.length} record${plan.copy.length === 1 ? "" : "s"} on Vercel DNS, copied from the snapshot. Records already there are left alone.`,
        "Nothing changes for visitors or email yet. Magic then shows the Vercel nameservers to set at your registrar; you make that switch yourself, when you're ready.",
      ],
      warnings: plan.warnings,
    },
  });
  return { approval, reused, plan };
}

function parseRecords(v: unknown): DnsRecord[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((r): r is DnsRecord => !!r && typeof r === "object" && typeof (r as DnsRecord).type === "string" && typeof (r as DnsRecord).name === "string" && typeof (r as DnsRecord).value === "string")
    .filter((r) => /^[A-Z]{1,6}$/.test(r.type) && r.name.length <= 200 && r.value.length <= 2000)
    .slice(0, MAX_COPY);
}

export async function runApprovedDnsZonePrep(actor: Actor, approval: ApprovalRow): Promise<{ apex: string; created: number; existing: number; failed: string[]; nameservers: string[] }> {
  if (!approval.project_id) throw new MagicError("validation", "This approval isn't linked to a website.");
  const projectId = approval.project_id;
  const t = await requireTarget(actor, projectId);
  const { apex, anchor } = await apexFor(actor, projectId);
  if (approval.plan.apex !== apex || (approval.plan.connection_id ?? null) !== t.connectionId) throw new MagicError("validation", "The website's domain or Vercel connection changed since this was requested. Nothing was changed; ask again.");
  const records = parseRecords(approval.plan.records);

  // 1. The domain on this Vercel account (adding it creates its DNS zone).
  const info = await vercelDomainInfo(t, apex);
  if (!info?.inAccount) {
    try {
      await vercelRequest(t.token, "POST", "/v7/domains", { teamId: t.teamId, body: { method: "add", name: apex, zone: true } });
    } catch (e) {
      if (e instanceof VercelApiError && e.status === 409) throw new MagicError("validation", `Vercel won't add ${apex} to this account: it's in use on another Vercel account. Remove it there first.`);
      vercelToMagicError(e, `Couldn't add ${apex} to Vercel DNS.`);
    }
  }

  // 2. Copy records that aren't there yet. Never replace anything.
  let zone: ZoneRecord[];
  try {
    zone = await zoneRecords(t, apex);
  } catch (e) {
    vercelToMagicError(e, "Couldn't read the domain's records on Vercel.");
  }
  let created = 0;
  let existing = 0;
  const failed: string[] = [];
  for (const r of records) {
    if (zone.some((z) => sameRecord(z, r))) {
      existing++;
      continue;
    }
    if (r.type === "CNAME" && zone.some((z) => z.name === r.name)) {
      failed.push(`${r.name || "@"} CNAME: another record already exists at that name on Vercel, so Magic didn't add it.`);
      continue;
    }
    try {
      await vercelRequest(t.token, "POST", `/v2/domains/${encodeURIComponent(apex)}/records`, { teamId: t.teamId, body: vercelRecordBody(r) });
      created++;
    } catch (e) {
      failed.push(`${r.name || "@"} ${r.type}: ${safeErrorMessage(e)}`.slice(0, 200));
    }
  }
  const after = await zoneRecords(t, apex).catch(() => zone);
  await saveSnapshot(actor, anchor.id, "post_change", "vercel_api", zoneAsRecords(after));
  const nameservers = (await vercelDomainInfo(t, apex))?.intendedNameservers ?? [];
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "dns.zone_prepared",
    summary: `Prepared ${apex} on Vercel DNS: ${created} record(s) added, ${existing} already there${failed.length ? `, ${failed.length} not added` : ""}`,
    details: { approval_id: approval.id, created, existing, failed: failed.slice(0, 10) },
  });
  return { apex, created, existing, failed, nameservers };
}

// ── Conflicting records (Vercel DNS) ────────────────────────────────────────

export type RecordFix = { record_id: string; name: string; fqdn: string; type: string; value: string; action: "update" | "delete"; new_type?: string; new_value?: string };

export async function listDnsConflicts(actor: Actor, projectId: string): Promise<{ apex: string; conflicts: Conflict[] }> {
  await getProject(actor, projectId);
  const { apex, rows } = await apexFor(actor, projectId);
  if (!rows.some((r) => r.workflow === "vercel_dns")) return { apex, conflicts: [] };
  const t = await requireTarget(actor, projectId);
  const wanted = rows
    .flatMap((r) => (Array.isArray(r.instructions) ? (r.instructions as DomainInstruction[]) : []))
    .filter((i): i is DomainInstruction & { type: "A" | "CNAME" } => i?.type === "A" || i?.type === "CNAME")
    .map((i) => ({ type: i.type, name: i.host === "@" ? "" : i.host, value: i.value, fqdn: i.fqdn }));
  if (!wanted.length) return { apex, conflicts: [] };
  try {
    return { apex, conflicts: findConflicts(await zoneRecords(t, apex), wanted) };
  } catch (e) {
    vercelToMagicError(e, "Couldn't read the domain's records on Vercel.");
  }
}

export function fixesFor(conflicts: readonly Conflict[]): RecordFix[] {
  const seen = new Set<string>();
  const out: RecordFix[] = [];
  for (const c of conflicts) {
    const first = !seen.has(c.wanted.name);
    seen.add(c.wanted.name);
    const base = { record_id: c.existing.id, name: c.existing.name, fqdn: c.fqdn, type: c.existing.type, value: c.existing.value };
    out.push(first ? { ...base, action: "update", new_type: c.wanted.type, new_value: c.wanted.value } : { ...base, action: "delete" });
  }
  return out;
}

/** Ask for approval to replace the records that stop the website's addresses working. */
export async function requestRecordFix(actor: Actor, projectId: string): Promise<{ approval: ApprovalRow; reused: boolean; fixes: RecordFix[] }> {
  assertWrite(actor);
  const t = await requireTarget(actor, projectId);
  const { apex, conflicts } = await listDnsConflicts(actor, projectId);
  if (!conflicts.length) throw new MagicError("validation", "No records are in the way. If an address still doesn't work, run Check on the Domains page.");
  const { anchor } = await apexFor(actor, projectId);
  const snap = await saveSnapshot(actor, anchor.id, "pre_change", "vercel_api", zoneAsRecords(await zoneRecords(t, apex)));
  const fixes = fixesFor(conflicts);
  const { approval, reused } = await requestApproval(actor, {
    projectId,
    action: "vercel.replace_dns_record",
    risk: "high",
    summary: `Replace ${fixes.length} DNS record${fixes.length === 1 ? "" : "s"} on ${apex} so the website's addresses work`,
    plan: {
      apex,
      connection_id: t.connectionId,
      snapshot_id: snap.id,
      fixes,
      steps: fixes.map((f) =>
        f.action === "update"
          ? `Change ${f.fqdn} from ${f.type} ${f.value} to ${f.new_type} ${f.new_value}.`
          : `Delete ${f.fqdn} ${f.type} ${f.value} (a second address record at the same name would keep sending some visitors to the old place).`
      ),
      warnings: [
        "Whatever these records pointed to stops getting visitors at these addresses. Make sure nothing still needs them.",
        "Magic saved a snapshot of every record first. To undo, recreate the old values from that snapshot (shown on the Domains page).",
        "If a record changes on Vercel before you approve, Magic stops and changes nothing.",
      ],
    },
  });
  return { approval, reused, fixes };
}

function parseFixes(v: unknown): RecordFix[] {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (f): f is RecordFix =>
      !!f &&
      typeof f === "object" &&
      typeof (f as RecordFix).record_id === "string" &&
      /^[A-Za-z0-9_-]{1,64}$/.test((f as RecordFix).record_id) &&
      ((f as RecordFix).action === "delete" || ((f as RecordFix).action === "update" && ((f as RecordFix).new_type === "A" || (f as RecordFix).new_type === "CNAME") && typeof (f as RecordFix).new_value === "string"))
  );
}

export async function runApprovedRecordFix(actor: Actor, approval: ApprovalRow): Promise<{ apex: string; changed: number }> {
  if (!approval.project_id) throw new MagicError("validation", "This approval isn't linked to a website.");
  const t = await requireTarget(actor, approval.project_id);
  const { apex, anchor } = await apexFor(actor, approval.project_id);
  if (approval.plan.apex !== apex || (approval.plan.connection_id ?? null) !== t.connectionId) throw new MagicError("validation", "The website's domain or Vercel connection changed since this was requested. Nothing was changed; ask again.");
  const fixes = parseFixes(approval.plan.fixes);
  if (!fixes.length) throw new MagicError("validation", "This request has no valid changes.");
  const zone = await zoneRecords(t, apex);
  for (const f of fixes) {
    const now = zone.find((z) => z.id === f.record_id);
    if (!now || !sameRecord(now, f)) throw new MagicError("validation", `${f.fqdn} changed on Vercel since this was requested. Nothing was changed; ask again.`);
  }
  let changed = 0;
  for (const f of fixes) {
    try {
      if (f.action === "update") {
        await vercelRequest(t.token, "PATCH", `/v1/domains/records/${encodeURIComponent(f.record_id)}`, { teamId: t.teamId, body: { type: f.new_type, value: f.new_value, ttl: 60, comment: "Replaced by Magic Setup" } });
      } else {
        await vercelRequest(t.token, "DELETE", `/v2/domains/${encodeURIComponent(apex)}/records/${encodeURIComponent(f.record_id)}`, { teamId: t.teamId });
      }
      changed++;
    } catch (e) {
      await saveSnapshot(actor, anchor.id, "post_change", "vercel_api", zoneAsRecords(await zoneRecords(t, apex).catch(() => zone)));
      throw new MagicError("validation", `Changed ${changed} of ${fixes.length} records, then Vercel refused ${f.fqdn}: ${safeErrorMessage(e)}. The snapshot from before is on the Domains page.`.slice(0, 400));
    }
  }
  await saveSnapshot(actor, anchor.id, "post_change", "vercel_api", zoneAsRecords(await zoneRecords(t, apex).catch(() => zone)));
  await audit({
    accountId: actor.accountId,
    projectId: approval.project_id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "dns.records_replaced",
    summary: `Replaced ${changed} DNS record(s) on ${apex}`,
    details: { approval_id: approval.id, fixes: fixes.map((f) => ({ fqdn: f.fqdn, action: f.action })) },
  });
  return { apex, changed };
}

/** Recent snapshots for the website's domain (for comparing and undoing by hand). */
export async function listDnsSnapshots(actor: Actor, projectId: string, limit = 5): Promise<DnsSnapshotView[]> {
  await getProject(actor, projectId);
  const rows = await domainRows(actor, projectId);
  if (!rows.length) return [];
  const { data } = await createAdminClient()
    .from("magic_dns_snapshots")
    .select("id, reason, source, captured_at, records")
    .eq("account_id", actor.accountId)
    .in("domain_id", rows.map((r) => r.id))
    .order("captured_at", { ascending: false })
    .limit(Math.min(limit, 20));
  return (data ?? []).map(toView);
}

// ── Redirects ───────────────────────────────────────────────────────────────

export async function requestRedirects(actor: Actor, projectId: string, input: { primary: string; permanent?: boolean }): Promise<{ approval: ApprovalRow; reused: boolean; items: RedirectPlanItem[] }> {
  assertWrite(actor);
  const t = await requireTarget(actor, projectId);
  const rows = await domainRows(actor, projectId);
  const primary = normalizeHostname(input.primary);
  if (!primary) throw new MagicError("validation", "That doesn't look like a domain name.");
  let items: RedirectPlanItem[];
  try {
    items = canonicalRedirects(rows.map((r) => r.hostname), primary, input.permanent === false ? 301 : 308);
  } catch (e) {
    throw new MagicError("validation", e instanceof Error ? e.message : "Couldn't plan the redirect.");
  }
  const current = rows.find((r) => r.is_canonical);
  const redirectFrom = items.find((i) => i.redirect);
  if (current?.hostname === primary && rows.find((r) => r.hostname === redirectFrom?.host)?.redirect_to === primary) {
    throw new MagicError("validation", `${primary} is already the main address${redirectFrom ? ` and ${redirectFrom.host} already redirects to it` : ""}.`);
  }
  const { approval, reused } = await requestApproval(actor, {
    projectId,
    action: "vercel.set_redirects",
    risk: "medium",
    summary: `Make ${primary} the main address${redirectFrom ? ` (${redirectFrom.host} redirects to it)` : ""}`,
    plan: {
      vercel_project_id: t.vercelProjectId,
      connection_id: t.connectionId,
      items,
      steps: [
        `${primary} serves the website.`,
        ...(redirectFrom ? [`${redirectFrom.host} sends visitors to ${primary} with a ${redirectFrom.code} ${redirectFrom.code === 308 ? "permanent" : "redirect"}.`] : []),
      ],
      warnings: [
        "Browsers and search engines remember permanent redirects. Switching back later works, but some visitors may keep the old redirect for a while.",
        "Sign-in links and settings that name the old main address (e.g. in Supabase or Resend) may need updating; Magic's Health check flags these.",
      ],
    },
  });
  return { approval, reused, items };
}

function parseRedirectItems(v: unknown): RedirectPlanItem[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((i): i is RedirectPlanItem => !!i && typeof i === "object" && typeof (i as RedirectPlanItem).host === "string")
    .filter((i) => normalizeHostname(i.host) === i.host && (i.redirect === null || normalizeHostname(String(i.redirect)) === i.redirect) && [null, 301, 302, 307, 308].includes(i.code))
    .slice(0, 2);
}

export async function runApprovedRedirects(actor: Actor, approval: ApprovalRow): Promise<{ primary: string }> {
  if (!approval.project_id) throw new MagicError("validation", "This approval isn't linked to a website.");
  const projectId = approval.project_id;
  const t = await requireTarget(actor, projectId);
  if (approval.plan.vercel_project_id !== t.vercelProjectId) throw new MagicError("validation", "The website's Vercel project changed since this was requested. Nothing was changed; ask again.");
  const items = parseRedirectItems(approval.plan.items);
  const primary = items.find((i) => i.redirect === null)?.host;
  const rows = await domainRows(actor, projectId);
  if (!primary || !items.every((i) => rows.some((r) => r.hostname === i.host))) throw new MagicError("validation", "The website's domains changed since this was requested. Nothing was changed; ask again.");
  // The main address first (stops redirecting), then the other points at it: never a loop.
  for (const i of [...items].sort((a, b) => (a.redirect === null ? -1 : 0) - (b.redirect === null ? -1 : 0))) {
    try {
      await vercelRequest(t.token, "PATCH", `/v9/projects/${encodeURIComponent(t.vercelProjectId)}/domains/${encodeURIComponent(i.host)}`, {
        teamId: t.teamId,
        body: { redirect: i.redirect, redirectStatusCode: i.code },
      });
    } catch (e) {
      vercelToMagicError(e, `Couldn't update ${i.host} on Vercel.`);
    }
  }
  const admin = createAdminClient();
  for (const i of items) {
    await admin
      .from("magic_domains")
      .update({ is_canonical: i.redirect === null, redirect_to: i.redirect, redirect_status_code: i.code })
      .eq("account_id", actor.accountId)
      .eq("project_id", projectId)
      .eq("hostname", i.host);
  }
  await admin.from("magic_domains").update({ is_canonical: false }).eq("account_id", actor.accountId).eq("project_id", projectId).neq("hostname", primary);
  await admin.from("magic_projects").update({ primary_domain: primary }).eq("id", projectId).eq("account_id", actor.accountId);
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "domain.redirects_set",
    summary: `Made ${primary} the main address${items.length > 1 ? `; ${items.find((i) => i.redirect)?.host} redirects to it` : ""}`,
    details: { approval_id: approval.id, items },
  });
  return { primary };
}
