// Magic maintenance service (Stage 8a): health checks, diagnosis, runtime
// errors and repairs, shared by the website, the MCP tools and the hourly
// pg_cron job.
//
// A health check only *reads* from the platforms (GitHub, Vercel, Supabase,
// Resend, public HTTPS). It records each run in magic_health_checks (one row
// per check, grouped by run_id) and the summary on magic_projects. Repairs go
// through the catalogue in ../maintenance.ts: `auto` ones are idempotent and
// run when a person (or Claude, with write access) asks; `approval` ones only
// create an approval request; `manual` ones return instructions.
//
// Every service-role query is filtered by actor.accountId.

import "server-only";
import { randomUUID } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadAccountPlan, featureEnabled, requireFeature, billingLive } from "./entitlements";
import {
  REPAIRS,
  areasForProblem,
  diagnoseBuildLog,
  focusChecks,
  groupRuntimeErrors,
  overallStatus,
  parseRuntimeLogs,
  planRepairs,
  type BuildClue,
  type CheckStatus,
  type HealthArea,
  type HealthCheck,
  type HealthReport,
  type PlannedRepair,
  type RepairKind,
  type RuntimeErrorGroup,
} from "../maintenance";
import { MagicError, getProject, type Actor, type ProjectRow } from "./projects";
import { approvalUrl } from "./approvals";
import { audit } from "./audit";
import { getProjectRepository } from "./github";
import { deployLatest, getBuildLogs, getProductionState, getProjectHosting, readRuntimeLogs, requestProductionChange, type ProductionView } from "./vercel";
import { advanceDatabase, getDatabaseHealth, getProjectDatabase, requestDatabaseRestore, type DatabaseHealth } from "./supabase";
import { checkDomains, getProjectDomains, httpsWorks } from "./domains";
import { checkEmail } from "./email";
import { getSetupStatus, resumeSetup } from "../workflow/engine";
import { httpCheck, missingConnections, needsDatabase, needsEmail, safeLiveUrl } from "../workflow/steps";

const RETENTION_DAYS = 30;

function errText(e: unknown, fallback: string): string {
  return e instanceof MagicError ? e.message : fallback;
}

function fmtBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// ── Health check ────────────────────────────────────────────────────────────

/** Run every check for one website. Reads only; records the result unless persist=false. */
export async function runHealthCheck(actor: Actor, projectId: string, opts: { persist?: boolean } = {}): Promise<HealthReport> {
  const project = await getProject(actor, projectId);
  const checks: HealthCheck[] = [];
  const plan = project.setup_plan;

  if (project.status === "onboarding" || project.status === "planned" || !plan) {
    checks.push({ key: "setup", area: "setup", status: "unknown", title: "Setup", detail: "This website hasn't been set up yet, so there's nothing to check." });
    return finish(actor, project, checks, opts.persist);
  }

  const [missing, repo, prod, hosting, domains, db, setup] = await Promise.all([
    missingConnections(actor.accountId, plan).catch(() => null),
    getProjectRepository(actor, projectId, { live: true }).catch(() => null),
    getProductionState(actor, projectId).catch((e: unknown) => ({ error: errText(e, "Couldn't reach Vercel.") })),
    getProjectHosting(actor, projectId).catch(() => null),
    getProjectDomains(actor, projectId).catch(() => null),
    getProjectDatabase(actor, projectId).catch(() => null),
    getSetupStatus(actor, projectId).catch(() => null),
  ]);

  // Accounts
  if (missing === null) checks.push({ key: "accounts", area: "accounts", status: "unknown", title: "Accounts", detail: "Couldn't check the connected accounts right now." });
  else {
    const broken = missing.filter((m) => !m.switchedOff);
    checks.push(
      broken.length
        ? { key: "accounts", area: "accounts", status: "fail", title: "Accounts", detail: broken.map((m) => m.reason).join(" "), repairs: ["reconnect"], facts: { providers: broken.map((m) => m.provider).join(",") } }
        : { key: "accounts", area: "accounts", status: "ok", title: "Accounts", detail: "Every account this website needs is connected." }
    );
  }

  // Setup workflow
  if (setup) {
    if (setup.status === "failed") checks.push({ key: "setup", area: "setup", status: "fail", title: "Setup", detail: `The setup stopped: ${setup.lastError ?? "a step failed"}.`, repairs: ["resume_setup"], facts: { workflow_id: setup.id } });
    else if (setup.status === "awaiting_approval") checks.push({ key: "setup", area: "setup", status: "warn", title: "Setup", detail: "The setup is waiting for you to approve something on the Approvals page." });
    else if (setup.status === "awaiting_authorisation") checks.push({ key: "setup", area: "setup", status: "warn", title: "Setup", detail: "The setup is waiting for an account to be connected.", repairs: ["reconnect"] });
    else if (setup.status !== "completed" && setup.status !== "partially_complete" && setup.status !== "cancelled") checks.push({ key: "setup", area: "setup", status: "ok", title: "Setup", detail: `In progress: ${setup.statusLabel}.` });
  }

  // Repository
  if (!repo) checks.push({ key: "repository", area: "repository", status: "fail", title: "Code (GitHub)", detail: "This website has no GitHub repository in Magic.", repairs: setup ? ["resume_setup"] : [] });
  else if (repo.missing) checks.push({ key: "repository", area: "repository", status: "fail", title: "Code (GitHub)", detail: `GitHub no longer shows ${repo.fullName}. It may have been deleted, renamed or Magic's access removed.`, repairs: ["reconnect"], facts: { providers: "github" } });
  else if (repo.problem) checks.push({ key: "repository", area: "repository", status: "unknown", title: "Code (GitHub)", detail: `${repo.fullName}: ${repo.problem}` });
  else checks.push({ key: "repository", area: "repository", status: "ok", title: "Code (GitHub)", detail: `${repo.fullName} is reachable.` });

  // Hosting + live website
  hostingChecks(checks, hosting, prod as ProductionView | { error: string } | null);
  const live = safeLiveUrl(hosting?.liveUrl ?? project.live_url, project.primary_domain);
  if (live) {
    const r = await httpCheck(live);
    const targets = prod && !("error" in prod) ? prod.rollbackTargets : [];
    if (r.protectedSite) checks.push({ key: "website", area: "website", status: "warn", title: "Live website", detail: `${live.origin} answers, but it's behind Vercel's login protection, so visitors can't see it. Turn off Deployment Protection for production in Vercel's project settings.` });
    else if (r.ok) checks.push({ key: "website", area: "website", status: "ok", title: "Live website", detail: `${live.origin} is up (HTTP ${r.status}).` });
    else
      checks.push({
        key: "website",
        area: "website",
        status: "fail",
        title: "Live website",
        detail: r.status ? `${live.origin} answered with an error (HTTP ${r.status}).` : `${live.origin} didn't answer.`,
        repairs: targets.length ? ["rollback"] : [],
        facts: targets.length ? { rollback_target: targets[0].id } : {},
      });
  } else if (hosting) checks.push({ key: "website", area: "website", status: "warn", title: "Live website", detail: "No live address yet." });

  // Domains
  for (const d of domains?.domains ?? []) {
    const key = `domain:${d.hostname}`;
    if (d.state === "removed") checks.push({ key, area: "domains", status: "warn", title: d.hostname, detail: d.lastError ?? "This address isn't on the website's Vercel project any more. Connect it again on the Domains page." });
    else if (d.state !== "connected") checks.push({ key, area: "domains", status: "warn", title: d.hostname, detail: d.state === "needs_verification" ? "Waiting for the ownership record to be found." : "Waiting for the DNS records to be added or to spread (this can take a few hours).", repairs: ["recheck_domains"] });
    else if (d.redirectTo) checks.push({ key, area: "domains", status: "ok", title: d.hostname, detail: `Connected; sends visitors to ${d.redirectTo}.` });
    else {
      const https = await httpsWorks(d.hostname);
      checks.push(https ? { key, area: "domains", status: "ok", title: d.hostname, detail: "Connected and HTTPS works." } : { key, area: "domains", status: "fail", title: d.hostname, detail: "Connected, but HTTPS isn't working yet (the security certificate may still be on its way).", repairs: ["recheck_domains"] });
    }
  }

  // Database
  if (db || needsDatabase(plan)) {
    let dbHealth: DatabaseHealth | null = null;
    let dbProblem: string | null = null;
    if (db?.status === "ready") dbHealth = await getDatabaseHealth(actor, projectId).catch((e: unknown) => ((dbProblem = errText(e, "Couldn't reach Supabase.")), null));
    databaseCheck(checks, db, dbHealth, dbProblem);
  }

  // Email
  const emailWanted = needsEmail(plan);
  const email = await checkEmail(actor, projectId, { readOnly: true }).catch(() => null);
  if (email?.configured) {
    if (email.complete) checks.push({ key: "email", area: "email", status: "ok", title: "Email", detail: `${email.fromAddress ?? email.domain} is verified and sending.` });
    else if (email.status === "error" || email.lastError) checks.push({ key: "email", area: "email", status: "fail", title: "Email", detail: email.lastError ?? email.statusText ?? "Email setup hit a problem.", repairs: ["recheck_email"] });
    else checks.push({ key: "email", area: "email", status: "warn", title: "Email", detail: email.statusText ?? "Email setup isn't finished.", repairs: ["recheck_email"] });
  } else if (emailWanted) checks.push({ key: "email", area: "email", status: "warn", title: "Email", detail: email && !email.connected ? "Resend isn't connected, so the website can't send emails yet." : "Email isn't set up yet.", repairs: email && !email.connected ? ["reconnect"] : setup ? ["resume_setup"] : [], facts: email && !email.connected ? { providers: "resend" } : {} });

  return finish(actor, project, checks, opts.persist);
}

function hostingChecks(checks: HealthCheck[], hosting: Awaited<ReturnType<typeof getProjectHosting>> | null, prod: ProductionView | { error: string } | null) {
  if (!hosting) {
    checks.push({ key: "hosting", area: "hosting", status: "fail", title: "Hosting (Vercel)", detail: "This website isn't on Vercel yet." });
    return;
  }
  if (hosting.problem) checks.push({ key: "hosting", area: "hosting", status: "fail", title: "Hosting (Vercel)", detail: hosting.problem, repairs: ["reconnect"], facts: { providers: "vercel" } });
  if (!prod || "error" in prod) {
    if (!hosting.problem) checks.push({ key: "hosting", area: "hosting", status: "unknown", title: "Hosting (Vercel)", detail: prod && "error" in prod ? prod.error : "Couldn't read the deployments." });
    return;
  }
  const newest = [...prod.deployments].sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""))[0];
  if (!prod.currentId) {
    checks.push({ key: "hosting", area: "hosting", status: "fail", title: "Hosting (Vercel)", detail: newest?.state === "building" || newest?.state === "queued" ? "The first version is being published now." : "No version of the website has published successfully yet.", repairs: newest?.state === "error" ? ["redeploy"] : [], facts: newest ? { failed_deployment: newest.id } : {} });
    return;
  }
  if (prod.changing) checks.push({ key: "hosting", area: "hosting", status: "warn", title: "Hosting (Vercel)", detail: "Vercel is switching the live version right now." });
  else if (prod.rolledBack)
    checks.push({
      key: "hosting",
      area: "hosting",
      status: "warn",
      title: "Hosting (Vercel)",
      detail: "The live website is rolled back to an earlier version, so new code you push won't go live until the rollback is undone.",
      repairs: prod.newestReadyId && prod.newestReadyId !== prod.currentId ? ["undo_rollback"] : [],
    });
  else if (newest?.state === "error") checks.push({ key: "hosting", area: "hosting", status: "warn", title: "Hosting (Vercel)", detail: "The latest publish failed. The live website still shows the previous working version.", repairs: ["redeploy"], facts: { failed_deployment: newest.id } });
  else if (newest?.state === "building" || newest?.state === "queued") checks.push({ key: "hosting", area: "hosting", status: "ok", title: "Hosting (Vercel)", detail: "A new version is being published now." });
  else if (!hosting.problem) checks.push({ key: "hosting", area: "hosting", status: "ok", title: "Hosting (Vercel)", detail: `${hosting.name}: the latest version is live.` });
}

function databaseCheck(checks: HealthCheck[], db: Awaited<ReturnType<typeof getProjectDatabase>> | null, h: DatabaseHealth | null, problem: string | null) {
  const title = "Database (Supabase)";
  if (!db) return void checks.push({ key: "database", area: "database", status: "fail", title, detail: "This website needs a database but doesn't have one yet." });
  if (db.status === "error") return void checks.push({ key: "database", area: "database", status: "fail", title, detail: db.problem ?? "The database setup failed.", repairs: ["continue_database_setup"] });
  if (db.status !== "ready") return void checks.push({ key: "database", area: "database", status: "warn", title, detail: "The database is still being set up.", repairs: ["continue_database_setup"] });
  const stepErr = Object.entries(db.steps).find(([, s]) => s?.status === "error");
  if (stepErr) checks.push({ key: "database:setup", area: "database", status: "warn", title: "Database settings", detail: `A setup step didn't finish (${stepErr[0]}): ${stepErr[1]?.message ?? "failed"}.`, repairs: ["continue_database_setup"] });
  if (!h) return void checks.push({ key: "database", area: "database", status: "unknown", title, detail: problem ?? "Couldn't check the database right now." });
  if (h.state === "paused") return void checks.push({ key: "database", area: "database", status: "fail", title, detail: "The database is paused (Supabase pauses free projects after a week without activity). Sign-ups, logins and saved data won't work until it's woken.", repairs: ["restore_database"] });
  if (h.state === "provisioning") return void checks.push({ key: "database", area: "database", status: "warn", title, detail: `Supabase reports ${h.providerStatus ?? "it's busy"}; it should be back shortly.` });
  if (h.state !== "ready") return void checks.push({ key: "database", area: "database", status: "fail", title, detail: `Supabase reports the project as ${h.providerStatus ?? "unknown"}.` });
  const bad = h.services.filter((s) => s.status === "UNHEALTHY");
  const starting = h.services.filter((s) => s.status === "COMING_UP");
  const size = h.sizeBytes !== null ? ` Size: ${fmtBytes(h.sizeBytes)}.` : "";
  if (bad.length) checks.push({ key: "database", area: "database", status: "fail", title, detail: `Not working right now: ${bad.map((s) => s.name).join(", ")}.${size}` });
  else if (starting.length) checks.push({ key: "database", area: "database", status: "warn", title, detail: `Starting up: ${starting.map((s) => s.name).join(", ")}.${size}` });
  else checks.push({ key: "database", area: "database", status: "ok", title, detail: `${h.name} is healthy${h.services.length ? ` (${h.services.map((s) => s.name).join(", ")})` : ""}.${size}` });
}

async function finish(actor: Actor, project: ProjectRow, checks: HealthCheck[], persist = true): Promise<HealthReport> {
  const checkedAt = new Date().toISOString();
  const overall = overallStatus(checks);
  if (!persist) return { runId: null, checkedAt, overall, checks };
  const runId = randomUUID();
  const admin = createAdminClient();
  await admin.from("magic_health_checks").insert(
    checks.map((c) => ({
      account_id: actor.accountId,
      project_id: project.id,
      run_id: runId,
      area: c.area,
      check_key: c.key.slice(0, 120),
      status: c.status,
      summary: c.detail.slice(0, 1000),
      details: { title: c.title, repairs: c.repairs ?? [], facts: c.facts ?? {} },
      checked_at: checkedAt,
    }))
  );
  await admin.from("magic_projects").update({ health_status: overall, health_checked_at: checkedAt }).eq("id", project.id).eq("account_id", actor.accountId);
  await admin
    .from("magic_health_checks")
    .delete()
    .eq("account_id", actor.accountId)
    .eq("project_id", project.id)
    .lt("checked_at", new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString());
  return { runId, checkedAt, overall, checks };
}

type HealthRow = { run_id: string | null; area: string; check_key: string; status: CheckStatus; summary: string; details: { title?: string; repairs?: RepairKind[]; facts?: HealthCheck["facts"] }; checked_at: string };

export function reportFromRows(rows: HealthRow[]): HealthReport | null {
  if (!rows.length) return null;
  const checks: HealthCheck[] = rows.map((r) => ({
    key: r.check_key,
    area: r.area as HealthArea,
    status: r.status,
    title: r.details?.title ?? r.check_key,
    detail: r.summary,
    repairs: (r.details?.repairs ?? []).filter((k): k is RepairKind => k in REPAIRS),
    facts: r.details?.facts ?? {},
  }));
  return { runId: rows[0].run_id, checkedAt: rows[0].checked_at, overall: overallStatus(checks), checks };
}

/** The most recent recorded health check, or null. No provider calls. */
export async function latestHealth(actor: Actor, projectId: string): Promise<HealthReport | null> {
  await getProject(actor, projectId);
  const admin = createAdminClient();
  const { data: head } = await admin
    .from("magic_health_checks")
    .select("run_id")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .not("run_id", "is", null)
    .order("checked_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!head?.run_id) return null;
  const { data } = await admin
    .from("magic_health_checks")
    .select("run_id, area, check_key, status, summary, details, checked_at")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("run_id", head.run_id)
    .order("checked_at", { ascending: true });
  return reportFromRows((data ?? []) as HealthRow[]);
}

/** A recent report (≤ maxAgeMs old) or a fresh one. */
export async function recentHealth(actor: Actor, projectId: string, maxAgeMs = 10 * 60_000): Promise<HealthReport> {
  const last = await latestHealth(actor, projectId);
  if (last && Date.now() - Date.parse(last.checkedAt) <= maxAgeMs) return last;
  return runHealthCheck(actor, projectId);
}

// ── Runtime errors ──────────────────────────────────────────────────────────

export type RuntimeErrorsView = { deploymentId: string | null; linesRead: number; errors: RuntimeErrorGroup[]; note: string };

export async function getRuntimeErrors(actor: Actor, projectId: string, opts: { deploymentId?: string | null } = {}): Promise<RuntimeErrorsView> {
  requireFeature(actor, "advanced_diagnostics");
  const prod = await getProductionState(actor, projectId);
  if (!prod) throw new MagicError("validation", "This website isn't on Vercel yet.");
  const dep = opts.deploymentId ?? prod.currentId;
  if (!dep) return { deploymentId: null, linesRead: 0, errors: [], note: "No version of the website is live yet, so there are no runtime logs." };
  const text = await readRuntimeLogs(actor, projectId, dep);
  const lines = parseRuntimeLogs(text);
  return {
    deploymentId: dep,
    linesRead: lines.length,
    errors: groupRuntimeErrors(lines),
    note: lines.length
      ? "From Vercel's runtime logs for the live version (read for a few seconds; Vercel keeps only recent logs)."
      : "Vercel returned no recent runtime logs for the live version. Logs only appear once people visit pages that run server code.",
  };
}

// ── Diagnose ────────────────────────────────────────────────────────────────

export type Diagnosis = {
  report: HealthReport;
  areas: HealthArea[];
  focus: HealthCheck[];
  buildClues: BuildClue[];
  buildDeploymentId: string | null;
  runtime: RuntimeErrorsView | null;
  runtimeProblem: string | null;
  repairs: PlannedRepair[];
};

export async function diagnose(actor: Actor, projectId: string, problem?: string | null): Promise<Diagnosis> {
  requireFeature(actor, "advanced_diagnostics");
  const report = await runHealthCheck(actor, projectId);
  const areas = areasForProblem(problem);
  const focus = focusChecks(report.checks, areas);

  let buildClues: BuildClue[] = [];
  let buildDeploymentId: string | null = null;
  const failed = report.checks.find((c) => c.area === "hosting" && typeof c.facts?.failed_deployment === "string")?.facts?.failed_deployment;
  if (typeof failed === "string") {
    try {
      const logs = await getBuildLogs(actor, projectId, failed);
      buildClues = diagnoseBuildLog(logs.lines);
      buildDeploymentId = logs.deploymentId;
    } catch {
      /* build logs are a bonus */
    }
  }

  let runtime: RuntimeErrorsView | null = null;
  let runtimeProblem: string | null = null;
  const siteBad = report.checks.some((c) => c.area === "website" && c.status === "fail");
  if (siteBad || areas.includes("website") || areas.includes("database") || areas.includes("hosting") || !areas.length) {
    try {
      runtime = await getRuntimeErrors(actor, projectId);
    } catch (e) {
      runtimeProblem = errText(e, "Couldn't read the runtime logs.");
    }
  }
  return { report, areas, focus, buildClues, buildDeploymentId, runtime, runtimeProblem, repairs: planRepairs(report.checks) };
}

// ── Repairs ─────────────────────────────────────────────────────────────────

export async function planRepair(actor: Actor, projectId: string): Promise<{ report: HealthReport; repairs: PlannedRepair[] }> {
  const report = await recentHealth(actor, projectId);
  return { report, repairs: planRepairs(report.checks) };
}

export type RepairOutcome = {
  kind: RepairKind;
  outcome: "done" | "approval_needed" | "manual" | "not_needed" | "failed";
  message: string;
  approvalUrl?: string;
  /** The setup workflow should be nudged (resume_setup ran). */
  kickSetup?: boolean;
};

/**
 * Carry out repairs. Only repairs the current health check recommends are
 * run (a fresh check decides, so stale plans can't trigger anything), and
 * `approval` repairs only create a request a person must approve.
 */
export async function executeRepairs(actor: Actor, projectId: string, kinds: RepairKind[], opts: { origin: string; deploymentId?: string | null }): Promise<{ results: RepairOutcome[]; report: HealthReport }> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  requireFeature(actor, "magic_fix");
  const unique = [...new Set(kinds)].filter((k) => k in REPAIRS).slice(0, 6);
  if (!unique.length) throw new MagicError("validation", "Choose at least one repair.");
  const report = await runHealthCheck(actor, projectId);
  const planned = new Map(planRepairs(report.checks).map((r) => [r.kind, r]));
  const results: RepairOutcome[] = [];
  for (const kind of unique) {
    const p = planned.get(kind);
    if (!p) {
      results.push({ kind, outcome: "not_needed", message: `${REPAIRS[kind].title}: not needed right now (the latest health check doesn't call for it).` });
      continue;
    }
    try {
      results.push(await runRepair(actor, projectId, p, opts));
    } catch (e) {
      results.push({ kind, outcome: "failed", message: `${p.title}: ${errText(e, "it didn't work this time.")}` });
    }
  }
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "maintenance.repair",
    summary: `Repairs: ${results.map((r) => `${r.kind} → ${r.outcome}`).join(", ")}`.slice(0, 300),
    details: { results: results.map((r) => ({ kind: r.kind, outcome: r.outcome })) },
  });
  return { results, report };
}

async function runRepair(actor: Actor, projectId: string, p: PlannedRepair, opts: { origin: string; deploymentId?: string | null }): Promise<RepairOutcome> {
  switch (p.kind) {
    case "redeploy": {
      const d = await deployLatest(actor, projectId);
      return { kind: p.kind, outcome: "done", message: `Started publishing the latest code (${d.state === "ready" ? "live" : "in progress"}). Check the Deployments page in a minute or two.` };
    }
    case "continue_database_setup": {
      const db = await advanceDatabase(actor, projectId);
      return { kind: p.kind, outcome: "done", message: db ? `Database: ${db.status}${db.problem ? ` (${db.problem})` : ""}.` : "The database setup was checked." };
    }
    case "recheck_domains": {
      const ov = await checkDomains(actor, projectId);
      const waiting = ov.domains.filter((d) => d.state !== "connected" && d.state !== "removed").length;
      return { kind: p.kind, outcome: "done", message: ov.allLive ? "Every address is connected and HTTPS works." : `Checked. ${waiting} address${waiting === 1 ? " is" : "es are"} still waiting for DNS.` };
    }
    case "recheck_email": {
      const v = await checkEmail(actor, projectId);
      return { kind: p.kind, outcome: "done", message: v.complete ? "Email is verified and sending." : (v.statusText ?? "Checked email.") };
    }
    case "resume_setup": {
      const wf = await getSetupStatus(actor, projectId);
      if (!wf) return { kind: p.kind, outcome: "not_needed", message: "There's no setup to continue." };
      await resumeSetup(actor, wf.id);
      return { kind: p.kind, outcome: "done", message: "The setup is continuing. Progress shows on the website's Overview page.", kickSetup: true };
    }
    case "rollback": {
      const target = opts.deploymentId ?? (typeof p.facts.rollback_target === "string" ? p.facts.rollback_target : null);
      const { approval, reused } = await requestProductionChange(actor, projectId, { mode: "rollback", deploymentId: target });
      return { kind: p.kind, outcome: "approval_needed", message: `${reused ? "Already waiting" : "Asked"} for approval: ${approval.summary}. Nothing changes until it's approved.`, approvalUrl: approvalUrl(opts.origin, approval.id) };
    }
    case "undo_rollback": {
      const { approval, reused } = await requestProductionChange(actor, projectId, { mode: "promote" });
      return { kind: p.kind, outcome: "approval_needed", message: `${reused ? "Already waiting" : "Asked"} for approval: ${approval.summary}.`, approvalUrl: approvalUrl(opts.origin, approval.id) };
    }
    case "restore_database": {
      const { approval, reused } = await requestDatabaseRestore(actor, projectId);
      return { kind: p.kind, outcome: "approval_needed", message: `${reused ? "Already waiting" : "Asked"} for approval to wake the database.`, approvalUrl: approvalUrl(opts.origin, approval.id) };
    }
    case "reconnect": {
      const providers = typeof p.facts.providers === "string" && p.facts.providers ? p.facts.providers.split(",").join(", ") : "the account";
      return { kind: p.kind, outcome: "manual", message: `Reconnect ${providers} on the Connect accounts page: ${opts.origin}/magic/connect` };
    }
  }
}

// ── Scheduled checks (pg_cron → /api/magic/cron/health) ─────────────────────

const SCHEDULE_EVERY_MS = 24 * 3_600_000;

/** Act for the account's owner, read-only: scheduled checks never change anything. */
async function scheduledActor(accountId: string): Promise<Actor | null> {
  const admin = createAdminClient();
  const { data: owner } = await admin
    .from("magic_memberships")
    .select("user_id")
    .eq("account_id", accountId)
    .eq("role", "owner")
    .limit(1)
    .maybeSingle<{ user_id: string }>();
  if (!owner) return null;
  const plan = await loadAccountPlan(admin, accountId);
  return { accountId, userId: owner.user_id, supabase: admin, plan, canWrite: false, via: "system" };
}

/** Accounts that may be on a plan with monitoring (paid, comped, or set on the account). */
async function monitoringCandidateAccounts(): Promise<string[]> {
  const admin = createAdminClient();
  const paidPlans = ["builder", "agency"];
  const [{ data: subs }, { data: comps }, { data: accounts }] = await Promise.all([
    admin.from("magic_subscriptions").select("account_id").in("plan_id", paidPlans).in("status", ["active", "trialing", "past_due"]).limit(5000),
    admin.from("magic_subscriptions").select("account_id").not("comp_plan_id", "is", null).limit(5000),
    admin.from("magic_accounts").select("id").in("plan_id", paidPlans).limit(5000),
  ]);
  const ids = new Set<string>();
  for (const r of subs ?? []) ids.add(r.account_id as string);
  for (const r of comps ?? []) ids.add(r.account_id as string);
  for (const r of accounts ?? []) ids.add(r.id as string);
  return [...ids];
}

/** Check live websites not checked in the last 24 hours, oldest first, within a time budget. */
export async function runScheduledHealthChecks(opts: { budgetMs: number; limit?: number }): Promise<{ checked: number; failed: number }> {
  const started = Date.now();
  const cutoff = new Date(Date.now() - SCHEDULE_EVERY_MS).toISOString();
  // Daily monitoring is a paid feature once billing is live. Narrow to
  // accounts that might have it first, so free websites (oldest-checked
  // first) can't crowd paying ones out of each run.
  let eligible: string[] | null = null;
  if (billingLive()) {
    eligible = await monitoringCandidateAccounts();
    if (!eligible.length) return { checked: 0, failed: 0 };
  }
  let query = createAdminClient()
    .from("magic_projects")
    .select("id, account_id")
    .in("status", ["active", "attention"])
    .or(`health_checked_at.is.null,health_checked_at.lt.${cutoff}`);
  if (eligible) query = query.in("account_id", eligible.slice(0, 500));
  const { data } = await query.order("health_checked_at", { ascending: true, nullsFirst: true }).limit(opts.limit ?? 10);
  let checked = 0;
  let failed = 0;
  const actors = new Map<string, Actor | null>();
  for (const p of data ?? []) {
    if (Date.now() - started > opts.budgetMs) break;
    const accountId = p.account_id as string;
    if (!actors.has(accountId)) actors.set(accountId, await scheduledActor(accountId));
    const actor = actors.get(accountId);
    if (!actor || !featureEnabled(actor.plan, "monitoring")) continue;
    try {
      await runHealthCheck(actor, p.id as string);
      checked++;
    } catch {
      failed++;
    }
  }
  return { checked, failed };
}
