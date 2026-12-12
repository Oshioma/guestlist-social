// What each setup step actually does. Every step is a thin call into the same
// services the web app and Claude use (lib/magic/server/*), which are
// idempotent: they reconcile with what already exists before creating
// anything, so a step can be retried or resumed safely.
//
// A step never fakes progress: if something isn't built yet (email arrives
// in Stage 7b) it is skipped and marked "not available yet", and
// the workflow ends "partly done" rather than "done".

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { SetupPlan } from "../requirements";
import type { StepKey } from "./definition";
import type { StepOutcome } from "./logic";
import { MagicError, updateProjectContext, type Actor, type ProjectRow } from "../server/projects";
import { createProjectRepository, getProjectRepository, githubStatus } from "../server/github";
import { createHostingProject, deployLatest, getProjectHosting, listVercelConnections, vercelAvailable } from "../server/vercel";
import {
  advanceDatabase,
  checkDatabaseSecurity,
  databaseClientConfig,
  getProjectDatabase,
  listSupabaseConnections,
  requestDatabase,
  supabaseAvailable,
} from "../server/supabase";
import { getApproval, isExpired } from "../server/approvals";
import { checkDomains, connectDomain, getProjectDomains } from "../server/domains";

export type StepContext = {
  actor: Actor;
  project: ProjectRow;
  plan: SetupPlan;
  origin: string;
  step: { id: string; key: StepKey; output: Record<string, unknown>; approval_id: string | null; started_at: string | null };
  /** When an earlier step finished, keyed by step key (ISO time). */
  finishedAt: Partial<Record<StepKey, string>>;
};

export type StepRunner = (c: StepContext) => Promise<StepOutcome>;

const done = (note: string, output: Record<string, unknown> = {}): StepOutcome => ({ kind: "completed", note, output });

export function needsDatabase(plan: SetupPlan): boolean {
  return plan.features.database || plan.features.auth;
}

/** Which accounts this plan needs, and which of them aren't usable yet. */
export async function missingConnections(accountId: string, plan: SetupPlan): Promise<{ provider: string; reason: string; switchedOff?: boolean }[]> {
  const missing: { provider: string; reason: string; switchedOff?: boolean }[] = [];
  const gh = await githubStatus(accountId);
  if (!gh.available) missing.push({ provider: "github", reason: "GitHub isn't switched on in Magic Setup yet.", switchedOff: true });
  else if (!gh.connected) missing.push({ provider: "github", reason: gh.problem ?? "Connect GitHub." });
  else if (!gh.installations.some((i) => i.status === "active")) missing.push({ provider: "github", reason: "Install Magic Setup on your GitHub account so it can create the repository." });

  if (!vercelAvailable()) missing.push({ provider: "vercel", reason: "Vercel isn't switched on in Magic Setup yet.", switchedOff: true });
  else if (!(await listVercelConnections(accountId)).some((c) => c.status === "connected")) missing.push({ provider: "vercel", reason: "Connect Vercel." });

  if (needsDatabase(plan)) {
    if (!supabaseAvailable()) missing.push({ provider: "supabase", reason: "Supabase isn't switched on in Magic Setup yet.", switchedOff: true });
    else if (!(await listSupabaseConnections(accountId)).some((c) => c.status === "connected")) missing.push({ provider: "supabase", reason: "Connect Supabase." });
  }
  return missing;
}

/** Only fetch addresses Vercel gave us (https, *.vercel.app) or the website's own primary domain. */
export function safeLiveUrl(raw: string | null | undefined, primaryDomain?: string | null): URL | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.port || u.username || u.password) return null;
    const host = u.hostname.toLowerCase();
    if (host.endsWith(".vercel.app") && /^[a-z0-9-]+\.vercel\.app$/.test(host)) return u;
    if (primaryDomain && host === primaryDomain.toLowerCase()) return u;
    return null;
  } catch {
    return null;
  }
}

export async function httpCheck(url: URL, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; status: number; protectedSite: boolean }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetchImpl(url.toString(), { method: "GET", redirect: "manual", signal: ctrl.signal, cache: "no-store", headers: { "User-Agent": "Magic-Setup-Verify" } });
    await res.body?.cancel().catch(() => undefined);
    const protectedSite = res.status === 401 || res.status === 403;
    return { ok: (res.status >= 200 && res.status < 400) || protectedSite, status: res.status, protectedSite };
  } catch {
    return { ok: false, status: 0, protectedSite: false };
  } finally {
    clearTimeout(t);
  }
}

export const STEP_RUNNERS: Record<StepKey, StepRunner> = {
  async collect_requirements({ project }) {
    if (!project.setup_plan) throw new MagicError("validation", "Answer the setup questions first, so Magic knows what to build.");
    return done("Requirements saved", { site_type: project.site_type });
  },

  async determine_services({ plan }) {
    const services = plan.services.filter((s) => s.necessity === "required").map((s) => s.provider);
    return done(`${plan.templateLabel}: ${services.join(", ")}`, { template: plan.template, services });
  },

  async check_authorisations({ actor, plan }) {
    const missing = await missingConnections(actor.accountId, plan);
    const off = missing.filter((m) => m.switchedOff);
    if (off.length) throw new MagicError("validation", off.map((m) => m.reason).join(" ") + " Setup can't continue until it is.");
    return done(missing.length ? `Still to connect: ${missing.map((m) => m.provider).join(", ")}` : "Every account is connected", { missing });
  },

  async request_authorisations({ actor, plan, origin }) {
    const missing = await missingConnections(actor.accountId, plan);
    if (!missing.length) return done("Every account is connected");
    return {
      kind: "waiting",
      wait: "awaiting_authorisation",
      note: `Connect ${missing.map((m) => m.provider).join(", ")} at ${origin}/magic/connect. ${missing.map((m) => m.reason).join(" ")}`,
      output: { missing, connect_url: `${origin}/magic/connect` },
    };
  },

  async create_repository({ actor, project }) {
    const repo = await createProjectRepository(actor, project.id);
    return done(`${repo.created ? "Created" : "Using"} ${repo.fullName}`, { repository: repo.fullName, url: repo.url });
  },

  async initialise_starter({ actor, project }) {
    // The starter code is committed in the same step as the repository is
    // created; here we confirm it's there (and finish it if a retry is needed).
    let repo = await getProjectRepository(actor, project.id, { live: true });
    if (!repo || repo.status !== "active") repo = await createProjectRepository(actor, project.id);
    if (repo.missing) throw new MagicError("validation", "GitHub no longer shows the website's repository to Magic. Check it still exists and that Magic Setup can access it.");
    const commits = repo.recentCommits ?? [];
    if (!commits.length) throw new MagicError("internal", "The repository has no commits yet.");
    return done("Starter website and project notes are in the repository", { latest_commit: commits[0]?.sha ?? null });
  },

  async create_database({ actor, project, step, origin }) {
    const db = await getProjectDatabase(actor, project.id);
    if (db) return done(`Database ${db.name} exists`, { ref: db.ref });
    if (step.approval_id) {
      const a = await getApproval(actor, step.approval_id);
      if (a.status === "pending" && !isExpired(a)) {
        return { kind: "waiting", wait: "awaiting_approval", note: `Approve the database at ${origin}/magic/approvals/${a.id}`, output: { approval_id: a.id, approval_url: `${origin}/magic/approvals/${a.id}` } };
      }
      if (a.status === "rejected") throw new MagicError("validation", "You chose not to create the database, so setup stopped here. Press Resume if you change your mind.");
      if (a.status === "consumed" && a.error) throw new MagicError("validation", `Creating the database didn't work: ${a.error}`);
      if (a.status === "consumed") {
        const again = await getProjectDatabase(actor, project.id);
        if (again) return done(`Database ${again.name} created`, { ref: again.ref });
      }
      // Expired, or approved but nothing recorded: fall through and ask again.
    }
    const { approval, plan } = await requestDatabase(actor, project.id);
    return {
      kind: "waiting",
      wait: "awaiting_approval",
      note: `Approve the database at ${origin}/magic/approvals/${approval.id}. ${plan.costNotes[0] ?? ""}`.trim(),
      output: { approval_id: approval.id, approval_url: `${origin}/magic/approvals/${approval.id}` },
    };
  },

  async apply_migrations({ actor, project }) {
    const db = await advanceDatabase(actor, project.id);
    if (!db) throw new MagicError("validation", "The database is missing. Press Resume to set it up again.");
    if (db.status === "ready") return done("Starter tables with security rules are in place", { ref: db.ref, steps: db.steps });
    if (db.status === "error") throw new MagicError("validation", db.problem ?? "The database needs attention. Open it on the Database page.");
    return { kind: "waiting", wait: "awaiting_external_verification", note: "Supabase is still setting up the database (usually a couple of minutes).", output: { status: db.status } };
  },

  async create_hosting_project({ actor, project }) {
    try {
      const h = await createHostingProject(actor, project.id);
      return done(`${h.created ? "Created" : "Using"} Vercel project ${h.name}`, { name: h.name, dashboard: h.dashboardUrl });
    } catch (e) {
      // A customer-only step: Vercel's GitHub app must be able to see the repository. Wait and re-check.
      if (e instanceof MagicError && /Vercel's GitHub app/.test(e.message)) return { kind: "waiting", wait: "awaiting_authorisation", note: e.message };
      throw e;
    }
  },

  async configure_environment({ actor, project }) {
    if (!needsDatabase(project.setup_plan!)) return { kind: "skipped", note: "No database, so there are no settings to add." };
    const db = await advanceDatabase(actor, project.id);
    const env = db?.steps.vercel_env;
    if (env?.status === "done") return done("Database address and public key added to Vercel", {});
    throw new MagicError(env?.status === "error" ? "internal" : "validation", env?.message ?? "Couldn't add the database settings to Vercel yet.");
  },

  async connect_repository_to_hosting({ actor, project }) {
    const [h, repo] = await Promise.all([getProjectHosting(actor, project.id), getProjectRepository(actor, project.id)]);
    if (!h || h.status !== "active") throw new MagicError("validation", "The website isn't on Vercel yet.");
    if (!repo) throw new MagicError("validation", "The website has no GitHub repository.");
    const { data } = await createAdminClient()
      .from("magic_provider_resources")
      .select("metadata")
      .eq("account_id", actor.accountId)
      .eq("project_id", project.id)
      .eq("provider", "vercel")
      .eq("resource_type", "project")
      .eq("status", "active")
      .maybeSingle();
    const linked = (data?.metadata as { repo?: string } | null)?.repo;
    if (linked && linked !== repo.fullName) throw new MagicError("validation", `The Vercel project publishes ${linked}, not ${repo.fullName}.`);
    return done(`Every push to ${repo.fullName} publishes automatically`, { repo: repo.fullName });
  },

  async deploy({ actor, project, finishedAt }) {
    const h = await getProjectHosting(actor, project.id, { live: true });
    if (!h) throw new MagicError("validation", "The website isn't on Vercel yet.");
    const prod = (h.deployments ?? []).filter((d) => d.target === "production");
    const since = finishedAt.configure_environment ? new Date(finishedAt.configure_environment).getTime() - 60_000 : 0;
    const fresh = prod.find((d) => d.state !== "error" && d.state !== "canceled" && (!d.createdAt || new Date(d.createdAt).getTime() >= since));
    if (fresh) return done("Publishing started", { deployment: fresh.id });
    const d = await deployLatest(actor, project.id);
    return done("Publishing started", { deployment: d.id });
  },

  async verify_website({ actor, project }) {
    const h = await getProjectHosting(actor, project.id, { live: true });
    if (!h) throw new MagicError("validation", "The website isn't on Vercel yet.");
    const latest = (h.deployments ?? []).find((d) => d.target === "production");
    if (!latest || latest.state === "queued" || latest.state === "building") {
      return { kind: "waiting", wait: "awaiting_external_verification", note: "Vercel is publishing the website (usually a minute or two)." };
    }
    if (latest.state === "error" || latest.state === "canceled") {
      throw new MagicError("validation", `Publishing failed${latest.error ? `: ${latest.error}` : ""}. Ask Claude to read the build log (magic_get_build_logs) and fix the code, then press Resume.`);
    }
    const url = safeLiveUrl(h.liveUrl ?? project.live_url, project.primary_domain);
    if (!url) return { kind: "waiting", wait: "awaiting_external_verification", note: "Waiting for Vercel to give the website its address." };
    const r = await httpCheck(url);
    if (!r.ok) return { kind: "waiting", wait: "awaiting_external_verification", note: `The website didn't answer properly yet (${r.status || "no response"}).`, output: { url: url.toString(), status: r.status } };
    return done(
      r.protectedSite ? `Live at ${url.origin}, behind Vercel's login protection` : `Live at ${url.origin}`,
      { url: url.origin, status: r.status, protected: r.protectedSite }
    );
  },

  async configure_domain(c) {
    const domain = c.plan.domain ?? c.project.primary_domain;
    if (!domain) return { kind: "skipped", note: "No domain to connect: your website uses its free .vercel.app address. You can add one on the Domains page any time." };
    const current = await getProjectDomains(c.actor, c.project.id);
    const ov = current.domains.length ? await checkDomains(c.actor, c.project.id) : await connectDomain(c.actor, c.project.id, domain);
    const main = ov.domains.find((d) => d.isCanonical) ?? ov.domains[0];
    if (ov.allLive && main) return done(`${main.hostname} is connected and HTTPS works.`, { domain: main.hostname });
    const records = ov.domains.flatMap((d) => d.instructions);
    const problem = ov.domains.find((d) => d.lastError)?.lastError;
    const provider = ov.domains.find((d) => d.dnsProvider)?.dnsProvider;
    const onVercel = ov.domains.some((d) => d.workflow === "vercel_dns");
    const note = problem
      ? problem
      : records.length
        ? onVercel
          ? `Adding ${records.length} DNS record${records.length === 1 ? "" : "s"} on Vercel for ${main?.hostname}.`
          : `Add ${records.length} DNS record${records.length === 1 ? "" : "s"} for ${main?.hostname} at ${provider ?? "your domain provider"} (the Domains page shows exactly what). Magic keeps checking; changes can take a few hours to show up.`
        : `Waiting for ${main?.hostname}'s HTTPS certificate. Vercel issues it automatically once the address points at your website.`;
    return {
      kind: "waiting",
      wait: "awaiting_external_verification",
      pace: "dns",
      note,
      output: { connect_url: `${c.origin}/magic/projects/${c.project.id}/domains`, records: records.length },
    };
  },

  async configure_email() {
    return { kind: "skipped", notAvailableYet: true, note: "Email sending (Resend) arrives in the next stage of Magic Setup." };
  },

  async verify_authentication({ actor, project }) {
    const cfg = await databaseClientConfig(actor, project.id);
    if (!cfg) throw new MagicError("validation", "The database isn't ready, so sign-up can't be checked.");
    // A real sign-up would create a user and send an email, so we check that
    // the sign-in service answers with the website's own public key instead.
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(`${cfg.url}/auth/v1/settings`, { headers: { apikey: cfg.publishableKey }, redirect: "error", signal: ctrl.signal, cache: "no-store" });
      const body = (await res.json().catch(() => ({}))) as { external?: { email?: boolean }; disable_signup?: boolean };
      if (!res.ok) throw new MagicError("internal", `The sign-in service answered ${res.status}.`);
      const notes = [
        body.external?.email === false ? "Email sign-up is switched off in Supabase." : null,
        body.disable_signup ? "New sign-ups are switched off in Supabase." : null,
        cfg.authUrlsDone ? null : "Sign-in emails don't point at the live website yet.",
      ].filter(Boolean);
      return done(notes.length ? `Sign-in service answers. ${notes.join(" ")}` : "Sign-in service answers with the website's key", { email: body.external?.email ?? null, warnings: notes });
    } catch (e) {
      if (e instanceof MagicError) throw e;
      throw new MagicError("internal", "Couldn't reach the website's sign-in service.");
    } finally {
      clearTimeout(t);
    }
  },

  async security_checks({ actor, project }) {
    const repo = await getProjectRepository(actor, project.id);
    const notes: string[] = [];
    if (repo && !repo.private) notes.push(`The repository ${repo.fullName} is public.`);
    let serious = 0;
    if (await databaseClientConfig(actor, project.id)) {
      const r = await checkDatabaseSecurity(actor, project.id);
      serious = r.findings.filter((f) => f.severity !== "info").length;
      if (serious) notes.push(`${serious} database security problem${serious === 1 ? "" : "s"} (see the Security page).`);
    }
    return done(notes.length ? notes.join(" ") : "No security problems found", { warnings: notes, database_findings: serious });
  },

  async generate_documentation({ actor, project, finishedAt }) {
    const [repo, hosting, db] = await Promise.all([
      getProjectRepository(actor, project.id),
      getProjectHosting(actor, project.id),
      getProjectDatabase(actor, project.id),
    ]);
    const parts = [repo && `code in GitHub ${repo.fullName}`, hosting && `hosted on Vercel (${hosting.name})`, db && `database in Supabase (${db.name})`].filter(Boolean);
    const tasks: string[] = [];
    if (project.setup_plan?.domainWorkflow && project.setup_plan.domainWorkflow !== "vercel_url") tasks.push("Connect the website's own domain (Magic Setup Stage 7).");
    if (project.setup_plan?.features.email) tasks.push("Set up email sending with Resend (Magic Setup Stage 7).");
    await updateProjectContext(actor, project.id, {
      addDecisions: [{ decision: `Initial setup by Magic: ${parts.join(", ")}.`, reason: finishedAt.verify_website ? "Website verified live." : undefined }],
      ...(tasks.length ? { addOutstandingTasks: tasks } : {}),
    });
    return done("Project notes updated for Claude", { outstanding: tasks });
  },

  async complete() {
    return done("Setup finished");
  },
};
