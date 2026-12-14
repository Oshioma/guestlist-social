// Security audit (Stage 8b): read-only checks across the services Magic is
// connected to, judged by lib/magic/audit-rules.ts and recorded in
// magic_security_findings (new findings opened, fixed ones resolved).
//
// A source that can't be checked (not connected, no permission, an API that
// didn't answer) is reported as "unknown" and its existing findings are left
// alone: Magic never claims something is fixed because it couldn't look.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  SOURCE_PREFIX,
  advisorFindings,
  auditHeadline,
  authFindings,
  deploymentProtectionFindings,
  emailDnsFindings,
  envFindings,
  headerFindings,
  repoFindings,
  sortFindings,
  type AdvisorLint,
  type AuditFinding,
  type AuditSource,
  type AuditSourceKey,
  type AuthConfig,
} from "../audit-rules";
import { githubRequest } from "../providers/github/api";
import { supabaseRequest } from "../providers/supabase/api";
import { vercelRequest } from "../providers/vercel/api";
import { apexDomain, isVercelProvidedHost, normalizeHostname } from "../domains";
import { resolveDmarc, resolveRecords } from "../dns/detect";
import { repositoryAccess } from "./github";
import { checkDatabaseSecurity, databaseAccess } from "./supabase";
import { hostingTarget, listProjectEnvNames } from "./vercel";
import { audit } from "./audit";
import { MagicError, getProject, type Actor } from "./projects";
import { safeErrorMessage } from "../redact";

export type SecurityAudit = { ranAt: string; headline: string; sources: AuditSource[]; findings: AuditFinding[] };

type SourceResult = { source: AuditSource; findings: AuditFinding[] };

const checked = (key: AuditSourceKey, label: string, findings: AuditFinding[], note: string | null = null): SourceResult => ({ source: { key, label, status: "checked", note }, findings });
const skipped = (key: AuditSourceKey, label: string, note: string): SourceResult => ({ source: { key, label, status: "skipped", note }, findings: [] });
const unknown = (key: AuditSourceKey, label: string, note: string): SourceResult => ({ source: { key, label, status: "unknown", note: note.slice(0, 200) }, findings: [] });

async function githubSource(actor: Actor, projectId: string): Promise<SourceResult> {
  const label = "Code (GitHub)";
  const repo = await repositoryAccess(actor, projectId);
  if (!repo) return skipped("github", label, "No repository connected, or GitHub isn't connected.");
  try {
    const r = await githubRequest<{ private: boolean; security_and_analysis?: Record<string, { status?: string }> | null }>(repo.token, "GET", `/repositories/${encodeURIComponent(repo.id)}`);
    // 204 = Dependabot alerts on, 404 = off (or no permission to tell: then unknown).
    const va = await githubRequest(repo.token, "GET", `/repos/${repo.fullName}/vulnerability-alerts`, { allow: [404, 403] }).catch(() => null);
    const vulnerabilityAlerts = va?.status === 204 ? true : va?.status === 404 && r.data.security_and_analysis ? false : null;
    return checked("github", label, repoFindings({ private: r.data.private, securityAndAnalysis: r.data.security_and_analysis ?? null, vulnerabilityAlerts }), vulnerabilityAlerts === null ? "Couldn't tell whether Dependabot alerts are on (needs admin access)." : null);
  } catch (e) {
    return unknown("github", label, `Couldn't read the repository: ${safeErrorMessage(e)}`);
  }
}

async function vercelSource(actor: Actor, projectId: string): Promise<SourceResult> {
  const label = "Hosting (Vercel)";
  const t = await hostingTarget(actor, projectId).catch(() => null);
  if (!t) return skipped("vercel", label, "The website isn't on Vercel yet.");
  try {
    const [envs, p] = await Promise.all([
      listProjectEnvNames(actor, projectId),
      vercelRequest<{ ssoProtection?: unknown; passwordProtection?: unknown }>(t.token, "GET", `/v9/projects/${encodeURIComponent(t.vercelProjectId)}`, { teamId: t.teamId }),
    ]);
    return checked("vercel", label, [...envFindings(envs), ...deploymentProtectionFindings({ ssoProtection: p.data.ssoProtection ?? null, passwordProtection: p.data.passwordProtection ?? null })]);
  } catch (e) {
    return unknown("vercel", label, `Couldn't read the project's settings: ${safeErrorMessage(e)}`);
  }
}

async function supabaseSource(actor: Actor, projectId: string): Promise<SourceResult[]> {
  const db = await databaseAccess(actor, projectId).catch(() => null);
  if (!db) return [skipped("supabase", "Database settings (Supabase)", "No database."), skipped("database", "Row-level security", "No database.")];
  const out: SourceResult[] = [];
  const findings: AuditFinding[] = [];
  const notes: string[] = [];
  let anyChecked = false;
  try {
    const { data } = await supabaseRequest<{ lints?: AdvisorLint[] }>(db.token, "GET", `/v1/projects/${db.ref}/advisors/security`, { retries: 1 });
    findings.push(...advisorFindings(Array.isArray(data?.lints) ? data.lints : []));
    anyChecked = true;
  } catch {
    notes.push("Supabase's security advisor didn't answer.");
  }
  try {
    const { data } = await supabaseRequest<AuthConfig>(db.token, "GET", `/v1/projects/${db.ref}/config/auth`, { retries: 1 });
    findings.push(...authFindings(data ?? {}));
    anyChecked = true;
  } catch {
    notes.push("Couldn't read the sign-in settings (the Supabase connection may lack permission).");
  }
  out.push(anyChecked ? checked("supabase", "Database settings (Supabase)", findings, notes.join(" ") || null) : unknown("supabase", "Database settings (Supabase)", notes.join(" ")));
  try {
    const r = await checkDatabaseSecurity(actor, projectId); // records its own db.* findings
    out.push({ source: { key: "database", label: "Row-level security", status: "checked", note: `${r.tables} table${r.tables === 1 ? "" : "s"} checked.` }, findings: [] });
  } catch (e) {
    out.push(unknown("database", "Row-level security", e instanceof MagicError ? e.message : "Couldn't read the database's tables."));
  }
  return out;
}

async function liveHost(actor: Actor, projectId: string): Promise<{ host: string | null; allowed: Set<string> }> {
  const project = await getProject(actor, projectId);
  const { data } = await createAdminClient().from("magic_domains").select("hostname, ssl_status").eq("account_id", actor.accountId).eq("project_id", projectId);
  const rows = (data ?? []) as { hostname: string; ssl_status: string | null }[];
  const allowed = new Set(rows.map((r) => r.hostname));
  const primary = project.primary_domain && rows.find((r) => r.hostname === project.primary_domain && r.ssl_status === "issued")?.hostname;
  let host = primary ?? null;
  if (!host && project.live_url) {
    try {
      const h = normalizeHostname(new URL(project.live_url).hostname);
      if (h && isVercelProvidedHost(h)) host = h;
    } catch {
      host = null;
    }
  }
  if (host) allowed.add(host);
  return { host, allowed };
}

/** Response headers of the live home page. Follows at most two redirects, only between the website's own addresses. */
async function liveHeaders(host: string, allowed: Set<string>): Promise<Record<string, string>> {
  let url = `https://${host}/`;
  for (let hop = 0; hop < 3; hop++) {
    const res = await fetch(url, { method: "GET", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(6_000), headers: { "User-Agent": "Magic-Setup-Audit" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      const next = new URL(res.headers.get("location")!, url);
      const h = normalizeHostname(next.hostname);
      if (next.protocol !== "https:" || !h || !(allowed.has(h) || isVercelProvidedHost(h))) break;
      url = `https://${h}${next.pathname}`;
      continue;
    }
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => (out[k.toLowerCase()] = v));
    await res.body?.cancel().catch(() => undefined);
    return out;
  }
  throw new Error("The home page redirects somewhere Magic doesn't check.");
}

async function websiteSource(actor: Actor, projectId: string): Promise<SourceResult> {
  const label = "Live website";
  const { host, allowed } = await liveHost(actor, projectId);
  if (!host) return skipped("website", label, "The website isn't live yet.");
  try {
    return checked("website", label, headerFindings(await liveHeaders(host, allowed)), `Checked https://${host}/`);
  } catch (e) {
    return unknown("website", label, `Couldn't load https://${host}/: ${safeErrorMessage(e)}`);
  }
}

async function emailSource(actor: Actor, projectId: string): Promise<SourceResult> {
  const label = "Email domain";
  const project = await getProject(actor, projectId);
  const { data: cfg } = await createAdminClient().from("magic_email_configurations").select("sending_domain").eq("account_id", actor.accountId).eq("project_id", projectId).limit(1).maybeSingle();
  const domain = normalizeHostname(String(cfg?.sending_domain ?? project.primary_domain ?? ""));
  if (!domain || isVercelProvidedHost(domain)) return skipped("email", label, "No custom domain yet.");
  const apex = apexDomain(domain);
  try {
    const [txt, dmarc, mx] = await Promise.all([resolveRecords(apex, "TXT"), resolveDmarc(apex), resolveRecords(apex, "MX")]);
    return checked("email", label, emailDnsFindings({ domain: apex, apexTxt: txt, dmarc, hasMx: mx.length > 0, sendsEmail: !!cfg }));
  } catch (e) {
    return unknown("email", label, `DNS lookups failed: ${safeErrorMessage(e)}`);
  }
}

/** Run every check, record the findings, and return them. */
export async function runSecurityAudit(actor: Actor, projectId: string): Promise<SecurityAudit> {
  await getProject(actor, projectId);
  const results = (
    await Promise.all([
      githubSource(actor, projectId).catch((e) => unknown("github", "Code (GitHub)", safeErrorMessage(e))),
      vercelSource(actor, projectId).catch((e) => unknown("vercel", "Hosting (Vercel)", safeErrorMessage(e))),
      supabaseSource(actor, projectId).catch((e) => [unknown("supabase", "Database settings (Supabase)", safeErrorMessage(e))]),
      websiteSource(actor, projectId).catch((e) => unknown("website", "Live website", safeErrorMessage(e))),
      emailSource(actor, projectId).catch((e) => unknown("email", "Email domain", safeErrorMessage(e))),
    ])
  ).flat();

  const admin = createAdminClient();
  const now = new Date().toISOString();
  const { data: open } = await admin.from("magic_security_findings").select("id, code").eq("account_id", actor.accountId).eq("project_id", projectId).eq("status", "open");
  const openRows = (open ?? []) as { id: string; code: string }[];
  for (const r of results) {
    if (r.source.status !== "checked" || r.source.key === "database") continue; // db.* is recorded by checkDatabaseSecurity
    const prefix = SOURCE_PREFIX[r.source.key];
    const current = new Set(r.findings.map((f) => f.code));
    const stale = openRows.filter((o) => o.code.startsWith(prefix) && !current.has(o.code)).map((o) => o.id);
    if (stale.length) await admin.from("magic_security_findings").update({ status: "resolved", resolved_at: now }).in("id", stale).eq("account_id", actor.accountId);
    // A source that came back clean also clears findings from an earlier skip.
    for (const f of r.findings) {
      if (openRows.some((o) => o.code === f.code)) continue;
      await admin.from("magic_security_findings").insert({ account_id: actor.accountId, project_id: projectId, code: f.code, severity: f.severity, title: f.title.slice(0, 200), description: f.description.slice(0, 1000) });
    }
  }
  // Database findings come from the table (written by checkDatabaseSecurity).
  const { data: dbOpen } = await admin.from("magic_security_findings").select("code, severity, title, description").eq("account_id", actor.accountId).eq("project_id", projectId).eq("status", "open").like("code", "db.%");
  const findings = sortFindings([...results.flatMap((r) => r.findings), ...((dbOpen ?? []) as AuditFinding[])]);
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "security.audit",
    summary: `Security audit: ${findings.length} finding(s); ${results.filter((r) => r.source.status === "unknown").length} source(s) couldn't be checked`,
  });
  return { ranAt: now, headline: auditHeadline(findings), sources: results.map((r) => r.source), findings };
}
