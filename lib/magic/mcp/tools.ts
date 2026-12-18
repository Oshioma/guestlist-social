// Magic Setup MCP tools: Stage 2 onboarding, projects and DNS detection;
// Stage 3 GitHub (connections, repository); Stage 4 Vercel (hosting,
// deployments, build logs).
//
// Each tool is a thin adapter over the same service functions the website
// uses (lib/magic/server/projects.ts), so Claude and the dashboard share one
// onboarding state. Nothing here creates infrastructure: tools that would
// arrive in later stages are simply not listed (see catalog.ts).

import "server-only";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { checkRateLimit } from "@/lib/auth/rate-limit";
import { detectDnsProvider } from "../dns/detect";
import { normalizeHostname, DOMAIN_WORKFLOW_COPY } from "../domains";
import {
  ONBOARDING_STEPS,
  SITE_TYPES,
  nextUnansweredStep,
  suggestedAccountsAnswer,
  stepIndex,
  type OnboardingStepId,
  type Requirements,
} from "../requirements";
import { CORE_PROVIDER_IDS, getProviderInfo, type MagicProviderId } from "../config/providers";
import { providerActivation } from "../providers/registry";
import {
  MagicError,
  getProject,
  getProjectContext,
  listProjects,
  startOnboarding,
  updateProjectContext,
  updateRequirements,
  contextPatchSchema,
  type Actor,
  type ProjectRow,
} from "../server/projects";
import { createProjectRepository, getProjectRepository, githubStatus } from "../server/github";
import { createHostingProject, deployLatest, getBuildLogs, getProjectHosting, vercelStatus, type DeploymentInfo } from "../server/vercel";
import {
  advanceDatabase,
  checkDatabaseSecurity,
  getDatabaseSchema,
  getProjectDatabase,
  requestDatabase,
  requestMigration,
  supabaseStatus,
  type DatabaseInfo,
} from "../server/supabase";
import { approvalUrl, getApproval, isExpired } from "../server/approvals";
import { after } from "next/server";
import { getSetupStatus, nudgeSetup, resumeSetup, runDueJobs, startSetup, type SetupView } from "../workflow/engine";
import { httpCheck, missingConnections, safeLiveUrl } from "../workflow/steps";
import { checkDomainAvailability, checkDomains, connectDomain, describeDomains, getProjectDomains } from "../server/domains";
import { checkEmail, configureEmail, describeEmail, getProjectEmail, sendTestEmail, type EmailView } from "../server/email";
import { diagnose, executeRepairs, getRuntimeErrors, planRepair, runHealthCheck } from "../server/health";
import { requestProductionChange } from "../server/vercel";
import { getDatabaseHealth } from "../server/supabase";
import { STATUS_MARK, STATUS_WORD, describeHealth, planRepairs, type PlannedRepair, type RepairKind } from "../maintenance";
import { listDnsConflicts, planNameserverMove, requestDnsZonePrep, requestRecordFix, requestRedirects } from "../server/dns";
import { runSecurityAudit } from "../server/security";
import { createConfigSnapshot, listBackups, planRestore, requestPitrRestore } from "../server/backups";
import { getCosts } from "../server/costs";
import { requireFeature, getBillingSummary } from "../server/entitlements";
import { getPaymentsStatus } from "../server/payments";
import { formatMoney } from "../costs";
import { MAGIC_MCP_LIVE_STAGE, MAGIC_TOOLS } from "./catalog";
import { ToolError, type ToolDef, type ToolOutput } from "./jsonrpc";

export type McpContext = {
  actor: Actor & { supabase: SupabaseClient };
  origin: string;
};

type Tool = ToolDef<McpContext>;

// ── Shared shapes ───────────────────────────────────────────────────────────

const STATUS_LABEL: Record<ProjectRow["status"], string> = {
  onboarding: "Answering questions",
  planned: "Ready to set up",
  provisioning: "Being set up",
  active: "Live",
  attention: "Needs attention",
  paused: "Paused",
  archived: "Archived",
};

const projectId = z.uuid().describe("The website's id, from magic_list_projects or magic_start.");
const yesNoUnsure = z.enum(["yes", "no", "unsure"]);

function projectSummary(p: ProjectRow, origin: string) {
  return {
    id: p.id,
    name: p.name,
    status: p.status,
    statusLabel: STATUS_LABEL[p.status],
    siteType: p.site_type,
    onboardingStep: p.onboarding_step,
    liveUrl: p.live_url,
    primaryDomain: p.primary_domain,
    dashboardUrl: `${origin}/magic/projects/${p.id}`,
    updatedAt: p.updated_at,
  };
}

const STEP_FIELDS: Record<OnboardingStepId, string[]> = {
  site_type: ["siteType"],
  name: ["name"],
  description: ["description"],
  domain: ["hasDomain", "domain"],
  accounts: ["needsAccounts"],
  email: ["needsEmail"],
  payments: ["needsPayments"],
  review: [],
};

function choicesFor(step: OnboardingStepId, r: Requirements) {
  switch (step) {
    case "site_type":
      return SITE_TYPES.map((s) => ({ value: s.id, label: s.label, hint: s.hint }));
    case "domain":
      return [
        { value: "yes", label: "Yes, I own one", hint: "Also send `domain`, e.g. mybakery.com" },
        { value: "no", label: "No, not yet", hint: "The site starts on a free .vercel.app address" },
        { value: "unsure", label: "Not sure", hint: "Treated as no for now" },
      ];
    case "accounts":
    case "email":
    case "payments": {
      const suggested = step === "accounts" ? suggestedAccountsAnswer(r.siteType) : undefined;
      return (["yes", "no", "unsure"] as const).map((v) => ({
        value: v,
        label: v === "yes" ? "Yes" : v === "no" ? "No" : "Not sure yet",
        ...(suggested === v ? { suggested: true } : {}),
      }));
    }
    default:
      return null;
  }
}

function onboardingState(p: ProjectRow, origin: string) {
  const step = p.status === "onboarding" || p.status === "planned" ? nextUnansweredStep(p.requirements) : "review";
  const def = ONBOARDING_STEPS[stepIndex(step)];
  const total = ONBOARDING_STEPS.length - 1;
  return {
    project: projectSummary(p, origin),
    complete: step === "review",
    progress: { answered: Math.min(stepIndex(step), total), of: total },
    currentQuestion:
      step === "review"
        ? null
        : { step, question: def.question, help: def.help, answerFields: STEP_FIELDS[step], choices: choicesFor(step, p.requirements) },
    answers: p.requirements,
    setupPlan: p.setup_plan,
  };
}

function onboardingText(state: ReturnType<typeof onboardingState>): string {
  const q = state.currentQuestion;
  if (!q) {
    return [
      `All questions for “${state.project.name}” are answered. Call magic_plan_setup to show the user what Magic recommends.`,
      `They can also review it at ${state.project.dashboardUrl}.`,
    ].join("\n");
  }
  const lines = [
    `Website: ${state.project.name} (${state.progress.answered}/${state.progress.of} questions answered).`,
    `Ask the user, in your own friendly words: “${q.question}” ${q.help}`,
  ];
  if (q.choices) lines.push(`Choices: ${q.choices.map((c) => `${c.label} (${c.value})${"suggested" in c ? " [suggested]" : ""}`).join(", ")}.`);
  lines.push(`Save the answer with magic_update_requirements using ${q.answerFields.join(" / ")}. Ask one question at a time.`);
  return lines.join("\n");
}

async function resolveProject(ctx: McpContext, id: string | undefined): Promise<ProjectRow> {
  if (id) return getProject(ctx.actor, id);
  const projects = await listProjects(ctx.actor);
  const pick = projects.find((p) => p.status === "onboarding") ?? projects.find((p) => p.status === "planned") ?? projects[0];
  if (!pick) throw new ToolError("There are no websites yet. Call magic_start to begin setting one up.");
  return pick;
}

// ── Tools ───────────────────────────────────────────────────────────────────

const magicStart: Tool = {
  name: "magic_start",
  title: "Run Magic: start a website",
  description:
    "Start setting up a new website, or resume the one the user was already setting up. Use when the user says “Run Magic” or wants to build a website. Returns the next question to ask. Creates nothing outside Magic.",
  input: z.object({
    startNew: z.boolean().optional().describe("Start a brand-new website even if one is half set up. Default false."),
  }),
  scope: "magic:write",
  readOnly: false,
  handler: async (args: { startNew?: boolean }, ctx) => {
    const { project, resumed } = await startOnboarding(ctx.actor, { forceNew: args.startNew });
    const state = onboardingState(project, ctx.origin);
    const lead = resumed
      ? `Resuming “${project.name}”, which the user had already started.`
      : "Started a new website. Nothing has been created on GitHub, Vercel or anywhere else yet.";
    return { text: `${lead}\n${onboardingText(state)}`, data: { resumed, ...state } };
  },
};

const getOnboardingStatus: Tool = {
  name: "magic_get_onboarding_status",
  title: "Onboarding status",
  description: "Show where the user is in setting up a website: answers so far and the next question. Omit projectId to use the website currently being set up.",
  input: z.object({ projectId: projectId.optional() }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { projectId?: string }, ctx) => {
    const state = onboardingState(await resolveProject(ctx, args.projectId), ctx.origin);
    return { text: onboardingText(state), data: state };
  },
};

const updateRequirementsTool: Tool = {
  name: "magic_update_requirements",
  title: "Save setup answers",
  description:
    "Save one or more of the user's answers about the website. Only send what the user actually said. When every question is answered, Magic works out the setup plan.",
  input: z.object({
    projectId,
    answers: z
      .object({
        siteType: z.enum(SITE_TYPES.map((s) => s.id) as [string, ...string[]]).optional(),
        name: z.string().max(80).optional(),
        description: z.string().max(1000).optional(),
        hasDomain: yesNoUnsure.optional(),
        domain: z.string().max(300).optional().describe("Only when hasDomain is yes, e.g. mybakery.com"),
        needsAccounts: yesNoUnsure.optional(),
        needsEmail: yesNoUnsure.optional(),
        needsPayments: yesNoUnsure.optional(),
      })
      .strict(),
  }),
  scope: "magic:write",
  readOnly: false,
  handler: async (args: { projectId: string; answers: Record<string, unknown> }, ctx) => {
    if (Object.keys(args.answers).length === 0) throw new ToolError("Send at least one answer.");
    const project = await updateRequirements(ctx.actor, args.projectId, args.answers);
    const state = onboardingState(project, ctx.origin);
    const text = state.complete
      ? `Saved. Every question is answered and the setup plan is ready.\n${(project.setup_plan?.summary ?? []).map((s) => `• ${s}`).join("\n")}\nShow this to the user. Nothing has been created yet.`
      : `Saved.\n${onboardingText(state)}`;
    return { text, data: state };
  },
};

const getConnectionLinks: Tool = {
  name: "magic_get_connection_links",
  title: "Accounts to connect",
  description:
    "List the platform accounts (GitHub, Vercel, Supabase, Resend, optionally Stripe) this website needs, whether each is connected, and where the user connects them.",
  input: z.object({ projectId: projectId.optional() }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { projectId?: string }, ctx) => {
    const projects = args.projectId ? [await getProject(ctx.actor, args.projectId)] : await listProjects(ctx.actor);
    const plan = projects.find((p) => p.setup_plan)?.setup_plan;
    const services: { provider: MagicProviderId; necessity: string; reason: string }[] = plan
      ? plan.services.filter((s) => s.necessity !== "not_needed")
      : CORE_PROVIDER_IDS.map((p) => ({ provider: p, necessity: "required", reason: "Part of every Magic website." }));
    const { data: conns } = await ctx.actor.supabase
      .from("magic_provider_connections")
      .select("provider, status, external_account_name")
      .eq("account_id", ctx.actor.accountId);
    const connectUrl = `${ctx.origin}/magic/connect`;
    const rows = services.map((s) => {
      const info = getProviderInfo(s.provider);
      const conn = (conns ?? []).find((c) => c.provider === s.provider && c.status === "connected");
      const available = providerActivation(s.provider).status === "available";
      return {
        provider: s.provider,
        name: info?.name ?? s.provider,
        whatItDoes: info?.plainEnglish ?? "",
        necessity: s.necessity,
        reason: s.reason,
        connected: !!conn,
        connectedAs: conn?.external_account_name ?? null,
        canConnectNow: available,
        connectUrl: available ? connectUrl : null,
      };
    });
    const anyAvailable = rows.some((r) => r.canConnectNow);
    const text = [
      ...rows.map(
        (r) =>
          `• ${r.name} (${r.necessity}): ${r.connected ? `connected${r.connectedAs ? ` as ${r.connectedAs}` : ""}` : r.canConnectNow ? "not connected yet" : "connecting opens soon"}. ${r.reason}`
      ),
      anyAvailable
        ? `The user connects accounts at ${connectUrl}. Each opens the platform's own sign-in; Magic never asks for passwords or keys in chat.`
        : "Connecting accounts isn't switched on in Magic Setup yet. Tell the user honestly that this is the next step of early access; their answers are saved.",
    ].join("\n");
    return { text, data: { services: rows, connectPage: connectUrl } };
  },
};

const listProjectsTool: Tool = {
  name: "magic_list_projects",
  title: "Magic Status: list websites",
  description: "List the user's websites and their status. Use for “Magic Status”.",
  input: z.object({ includeArchived: z.boolean().optional() }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { includeArchived?: boolean }, ctx) => {
    const projects = await listProjects(ctx.actor, { includeArchived: args.includeArchived });
    const rows = projects.map((p) => projectSummary(p, ctx.origin));
    const text = rows.length
      ? rows.map((r) => `• ${r.name}: ${r.statusLabel}${r.liveUrl ? ` (${r.liveUrl})` : ""} [id ${r.id}]`).join("\n")
      : "No websites yet. Say “Run Magic” to start one.";
    return {
      text,
      data: { projects: rows, plan: { name: ctx.actor.plan.name, maxWebsites: ctx.actor.plan.maxProjects } },
    };
  },
};

const createProject: Tool = {
  name: "magic_create_project",
  title: "Create a website",
  description: "Create a new website project (always new, unlike magic_start which resumes). Respects the plan's website limit.",
  input: z.object({ name: z.string().trim().min(1).max(80).optional() }),
  scope: "magic:write",
  readOnly: false,
  handler: async (args: { name?: string }, ctx) => {
    let { project } = await startOnboarding(ctx.actor, { forceNew: true });
    if (args.name) project = await updateRequirements(ctx.actor, project.id, { name: args.name });
    const state = onboardingState(project, ctx.origin);
    return { text: `Created “${project.name}”.\n${onboardingText(state)}`, data: state };
  },
};

const getProjectTool: Tool = {
  name: "magic_get_project",
  title: "Website details",
  description: "Get one website's details, answers and setup plan.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { projectId: string }, ctx) => {
    const p = await getProject(ctx.actor, args.projectId);
    const data = { ...projectSummary(p, ctx.origin), description: p.description, answers: p.requirements, setupPlan: p.setup_plan, domainWorkflow: p.domain_workflow };
    return { text: `${p.name}: ${STATUS_LABEL[p.status]}. ${p.description ?? ""}`.trim(), data };
  },
};

const getProjectContextTool: Tool = {
  name: "magic_get_project_context",
  title: "Magic Context: load a website",
  description:
    "Load everything needed to keep working on a website: summary, architecture, decisions, known issues, outstanding tasks and recent activity. Use for “Magic Context”, or at the start of a new chat about an existing website.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { projectId: string }, ctx) => {
    const p = await getProject(ctx.actor, args.projectId);
    const context = await getProjectContext(ctx.actor, p.id);
    const { data: activity } = await ctx.actor.supabase
      .from("magic_operation_logs")
      .select("action, summary, actor_type, outcome, created_at")
      .eq("account_id", ctx.actor.accountId)
      .eq("project_id", p.id)
      .order("created_at", { ascending: false })
      .limit(15);
    const lines = [
      `${p.name}: ${STATUS_LABEL[p.status]}.`,
      context?.summary ? `Summary: ${context.summary}` : null,
      context?.outstanding_tasks?.length ? `Outstanding tasks: ${(context.outstanding_tasks as { text?: string }[]).map((t) => t.text ?? String(t)).join("; ")}` : null,
      context?.known_issues?.length ? `Known issues: ${(context.known_issues as { text?: string }[]).map((t) => t.text ?? String(t)).join("; ")}` : null,
    ].filter(Boolean);
    return {
      text: lines.join("\n"),
      data: { project: projectSummary(p, ctx.origin), answers: p.requirements, setupPlan: p.setup_plan, context, recentActivity: activity ?? [] },
    };
  },
};

const getArchitecture: Tool = {
  name: "magic_get_project_architecture",
  title: "Magic Explain: architecture",
  description: "Explain, in plain English, how a website is (or will be) put together: which service does what, and how its address works. Use for “Magic Explain”.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { projectId: string }, ctx) => {
    const p = await getProject(ctx.actor, args.projectId);
    const plan = p.setup_plan;
    if (!plan) {
      throw new ToolError(`“${p.name}” doesn't have a plan yet: some setup questions are unanswered. Call magic_get_onboarding_status to continue.`);
    }
    const services = plan.services
      .filter((s) => s.necessity !== "not_needed")
      .map((s) => ({ provider: s.provider, name: getProviderInfo(s.provider)?.name ?? s.provider, role: getProviderInfo(s.provider)?.plainEnglish ?? "", necessity: s.necessity, reason: s.reason }));
    const domain = DOMAIN_WORKFLOW_COPY[plan.domainWorkflow];
    const text = [
      `${p.name} uses the “${plan.templateLabel}” starter.`,
      ...services.map((s) => `• ${s.name}: ${s.role} (${s.necessity}) ${s.reason}`),
      `Web address: ${domain.label}. ${domain.plain}`,
      p.status === "planned" || p.status === "onboarding" ? "This is the plan. Nothing has been created yet." : null,
    ]
      .filter(Boolean)
      .join("\n");
    return { text, data: { template: plan.template, templateLabel: plan.templateLabel, features: plan.features, services, domainWorkflow: plan.domainWorkflow, domain: plan.domain } };
  },
};

const updateContextTool: Tool = {
  name: "magic_update_project_context",
  title: "Record project notes",
  description:
    "Record decisions, known issues and outstanding tasks for a website so future chats can pick up where this one left off. Appends; use completeTasks / resolveKnownIssues with the exact text to remove items.",
  input: z.object({ projectId }).extend(contextPatchSchema.shape).strict(),
  scope: "magic:write",
  readOnly: false,
  handler: async (args: { projectId: string } & Record<string, unknown>, ctx) => {
    const { projectId: id, ...patch } = args;
    requireFeature(ctx.actor, "project_memory");
    const context = await updateProjectContext(ctx.actor, id, patch);
    return { text: `Saved. Notes are now at version ${context.version}.`, data: { context } };
  },
};

const planSetup: Tool = {
  name: "magic_plan_setup",
  title: "Show the setup plan",
  description:
    "Show which accounts and services the website needs, why, and what they may cost. Read-only: it never creates anything. If questions are still unanswered, says which.",
  input: z.object({ projectId: projectId.optional() }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { projectId?: string }, ctx) => {
    const p = await resolveProject(ctx, args.projectId);
    if (!p.setup_plan) {
      const state = onboardingState(p, ctx.origin);
      return { text: `The plan isn't ready: some questions are unanswered.\n${onboardingText(state)}`, data: { ready: false, ...state } };
    }
    const plan = p.setup_plan;
    const text = [
      `Setup plan for ${p.name} (${plan.templateLabel}):`,
      ...plan.summary.map((s) => `• ${s}`),
      ...(plan.costNotes.length ? ["Costs:", ...plan.costNotes.map((c) => `• ${c}`)] : []),
      "Next: if the user agrees, start the automatic setup with magic_execute_setup. It creates the private GitHub repository with the starter website, " +
        "the Supabase database (after the user approves it), the Vercel hosting and settings, publishes the website and checks it. Missing accounts and approvals pause it with links for the user. " +
        "Own-domain and email setup arrive in a later stage of Magic Setup. The user can follow progress at " +
        `${ctx.origin}/magic/projects/${p.id}.`,
    ].join("\n");
    return { text, data: { ready: true, project: projectSummary(p, ctx.origin), plan, liveStage: MAGIC_MCP_LIVE_STAGE } };
  },
};

const detectDns: Tool = {
  name: "magic_detect_dns_provider",
  title: "Where is a domain's DNS?",
  description:
    "Look up where a domain's DNS is hosted today (e.g. GoDaddy, Namecheap, Vercel) using public DNS. Read-only; changes nothing. Use when the user says they own a domain.",
  input: z.object({ domain: z.string().min(3).max(300).describe("e.g. mybakery.com") }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 15_000,
  handler: async (args: { domain: string }, ctx) => {
    const host = normalizeHostname(args.domain);
    if (!host) throw new ToolError("That doesn't look like a domain name, e.g. mybakery.com.");
    if (!(await checkRateLimit(`magic-dns-detect:${ctx.actor.accountId}`, 20, 600))) {
      throw new ToolError("Too many domain lookups in the last few minutes. Try again shortly.");
    }
    const result = await detectDnsProvider(host);
    return { text: result.summary, data: result as unknown as Record<string, unknown> };
  },
};

// ── Stage 3: GitHub ─────────────────────────────────────────────────────────

const checkConnections: Tool = {
  name: "magic_check_connections",
  title: "Check connected accounts",
  description:
    "Check which platform accounts are connected to Magic Setup and whether they still work (GitHub, Vercel and Supabase; Resend follows). Read-only.",
  input: z.object({}),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 20_000,
  handler: async (_args: Record<string, never>, ctx) => {
    const gh = await githubStatus(ctx.actor.accountId);
    const connectUrl = `${ctx.origin}/magic/connect`;
    const lines: string[] = [];
    if (!gh.available) lines.push("• GitHub: not switched on in Magic Setup yet.");
    else if (!gh.connected)
      lines.push(`• GitHub: ${gh.login ? `connection for ${gh.login} needs attention (${gh.problem ?? gh.status})` : "not connected"}. Connect at ${connectUrl}`);
    else {
      const active = gh.installations.filter((i) => i.status === "active").map((i) => i.target_login);
      lines.push(`• GitHub: connected as ${gh.login}.${active.length ? ` Can create repositories in: ${active.join(", ")}.` : ""}`);
      if (gh.problem) lines.push(`  ${gh.problem} Fix it at ${connectUrl}`);
    }
    const vc = await vercelStatus(ctx.actor.accountId);
    if (!vc.available) lines.push("• Vercel: not switched on in Magic Setup yet.");
    else if (!vc.connections.length) lines.push(`• Vercel: not connected. Connect at ${connectUrl}`);
    else
      for (const c of vc.connections)
        lines.push(`• Vercel (${c.name ?? "account"}${c.kind === "team" ? ", team" : ""}): ${c.status === "connected" ? "connected" : `needs attention: ${c.problem ?? c.status}. Fix it at ${connectUrl}`}`);
    const sb = await supabaseStatus(ctx.actor.accountId);
    if (!sb.available) lines.push("• Supabase: not switched on in Magic Setup yet.");
    else if (!sb.connections.length) lines.push(`• Supabase: not connected. Connect at ${connectUrl}`);
    else
      for (const c of sb.connections)
        lines.push(`• Supabase (${c.name ?? "organization"}): ${c.status === "connected" ? "connected" : `needs attention: ${c.problem ?? c.status}. Fix it at ${connectUrl}`}`);
    for (const p of ["resend"] as const) {
      lines.push(`• ${getProviderInfo(p)?.name ?? p}: ${providerActivation(p).status === "available" ? "available to connect" : "connecting opens in a later stage"}.`);
    }
    return { text: lines.join("\n"), data: { github: gh, vercel: vc, supabase: sb, connectUrl } };
  },
};

const getRepositoryTool: Tool = {
  name: "magic_get_repository",
  title: "Website's GitHub repository",
  description: "The website's GitHub repository (name, link, branch) and its five most recent commits. Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 20_000,
  handler: async (args: { projectId: string }, ctx) => {
    const repo = await getProjectRepository(ctx.actor, args.projectId, { live: true });
    if (!repo) {
      return {
        text: "This website doesn't have a GitHub repository yet. Use magic_create_repository (after the user agrees) or create one from the website's Infrastructure page.",
        data: { repository: null },
      };
    }
    const commits = (repo.recentCommits ?? []).map((c) => `  ${c.sha} ${c.message}${c.author ? ` (${c.author})` : ""}`);
    const text = [
      `Repository: ${repo.fullName} (${repo.private ? "private" : "public"}), branch ${repo.defaultBranch}`,
      repo.url,
      repo.missing ? "Warning: GitHub no longer shows this repository to Magic." : repo.problem ? `Problem: ${repo.problem}` : null,
      repo.status === "creating" ? "Setup didn't finish. Running magic_create_repository again completes it safely." : null,
      commits.length ? "Recent commits:\n" + commits.join("\n") : null,
      `To work on the code: git clone ${repo.url}.git`,
    ]
      .filter(Boolean)
      .join("\n");
    return { text, data: { repository: repo } };
  },
};

const createRepositoryTool: Tool = {
  name: "magic_create_repository",
  title: "Create the website's GitHub repository",
  description:
    "Create a PRIVATE GitHub repository for the website in the user's own GitHub account (or an organisation where Magic Setup is installed) and add the starter website plus CLAUDE.md and project docs as one commit. Free on GitHub. Ask the user before calling. Safe to call again: it never creates a duplicate and finishes an interrupted setup.",
  input: z.object({
    projectId,
    name: z.string().trim().min(1).max(100).optional().describe("Repository name. Defaults to the website's short name."),
    owner: z.string().trim().max(39).optional().describe("GitHub user or organisation. Defaults to the user's own account."),
  }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 55_000,
  handler: async (args: { projectId: string; name?: string; owner?: string }, ctx) => {
    if (!(await checkRateLimit(`magic-repo-create:${ctx.actor.accountId}`, 10, 3600))) {
      throw new ToolError("Too many repositories created in the last hour. Try again later.");
    }
    const repo = await createProjectRepository(ctx.actor, args.projectId, { name: args.name, owner: args.owner });
    return {
      text: `${repo.created ? "Created" : "Already set up:"} ${repo.fullName} (private), with the starter website and project docs.\n${repo.url}\nClone it with: git clone ${repo.url}.git`,
      data: { repository: repo },
    };
  },
};

// ── Stage 4: Vercel ─────────────────────────────────────────────────────────

const STATE_WORDS: Record<string, string> = { queued: "waiting to start", building: "publishing", ready: "live", error: "failed", canceled: "cancelled" };

function deploymentLine(d: DeploymentInfo) {
  return `${d.target === "production" ? "Live website" : "Preview"}: ${STATE_WORDS[d.state] ?? d.state}${d.commitMessage ? ` · “${d.commitMessage}”` : ""}${d.createdAt ? ` · ${d.createdAt.slice(0, 16).replace("T", " ")} UTC` : ""}${d.error ? ` · ${d.error}` : ""}`;
}

const getInfrastructureTool: Tool = {
  name: "magic_get_infrastructure",
  title: "Website infrastructure",
  description: "List the website's repository (GitHub), hosting (Vercel), live address, latest deployment and database (Supabase). Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 25_000,
  handler: async (args: { projectId: string }, ctx) => {
    // Ownership first: the lookups below swallow errors, so without this a
    // website from another workspace would read as "nothing set up yet".
    await getProject(ctx.actor, args.projectId);
    const [repo, hosting, db] = await Promise.all([
      getProjectRepository(ctx.actor, args.projectId).catch(() => null),
      getProjectHosting(ctx.actor, args.projectId, { live: true }).catch(() => null),
      getProjectDatabase(ctx.actor, args.projectId).catch(() => null),
    ]);
    const latest = hosting?.deployments?.[0];
    const text = [
      repo ? `• Code: GitHub ${repo.fullName} (${repo.status})` : "• Code: no GitHub repository yet (magic_create_repository).",
      hosting ? `• Hosting: Vercel project ${hosting.name}${hosting.accountName ? ` (${hosting.accountName})` : ""}` : "• Hosting: not on Vercel yet (magic_create_hosting).",
      hosting?.liveUrl ? `• Live at ${hosting.liveUrl}` : null,
      latest ? `• ${deploymentLine(latest)}` : null,
      hosting?.problem ? `• Problem: ${hosting.problem}` : null,
      db ? `• ${databaseLine(db)}` : "• Database: none yet (magic_create_database, if the website needs one).",
      "• Email (Resend): a later stage of Magic Setup.",
    ]
      .filter(Boolean)
      .join("\n");
    return { text, data: { repository: repo, hosting, database: db } };
  },
};

const createHostingTool: Tool = {
  name: "magic_create_hosting",
  title: "Put the website on Vercel",
  description:
    "Create the website's Vercel project in the user's own Vercel account, link it to its GitHub repository and start the first deployment. Free on Vercel's Hobby plan, which is for personal, non-commercial sites; business sites need Vercel Pro, so tell the user that and ask before calling. Needs Vercel's GitHub app installed on the repository owner (the result says if it isn't). Safe to call again.",
  input: z.object({ projectId }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 55_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-hosting-create:${ctx.actor.accountId}`, 10, 3600))) {
      throw new ToolError("Too many hosting set-ups in the last hour. Try again later.");
    }
    const h = await createHostingProject(ctx.actor, args.projectId);
    return {
      text: `${h.created ? "Created" : "Already set up:"} Vercel project ${h.name}. The first deployment has started; it usually takes a minute or two. Check with magic_get_deployment_status.${h.dashboardUrl ? `\nVercel: ${h.dashboardUrl}` : ""}`,
      data: { hosting: h },
    };
  },
};

const getDeploymentStatusTool: Tool = {
  name: "magic_get_deployment_status",
  title: "Deployment status",
  description: "Whether the website is live, its address, and its five most recent deployments. Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 25_000,
  handler: async (args: { projectId: string }, ctx) => {
    const hosting = await getProjectHosting(ctx.actor, args.projectId, { live: true });
    if (!hosting) return { text: "This website isn't on Vercel yet. Use magic_create_hosting (after the user agrees).", data: { hosting: null } };
    const deps = (hosting.deployments ?? []).slice(0, 5);
    const text = [
      hosting.liveUrl ? `Live at ${hosting.liveUrl}` : "Not live yet.",
      ...deps.map((d) => `• ${deploymentLine(d)}`),
      deps.some((d) => d.state === "error") ? "A deployment failed: magic_get_build_logs shows why." : null,
      hosting.problem ? `Problem: ${hosting.problem}` : null,
    ]
      .filter(Boolean)
      .join("\n");
    return { text, data: { liveUrl: hosting.liveUrl, deployments: deps } };
  },
};

const deployTool: Tool = {
  name: "magic_deploy",
  title: "Publish the latest code",
  description:
    "Publish the latest commit on the website's main branch to the live website (a Vercel production deployment). Pushing to main normally does this automatically; use this to retry or force a fresh publish. Ask the user first.",
  input: z.object({ projectId }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 30_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-deploy:${ctx.actor.accountId}`, 20, 3600))) {
      throw new ToolError("Too many deployments in the last hour. Try again later.");
    }
    const d = await deployLatest(ctx.actor, args.projectId);
    return { text: `Publishing started (${STATE_WORDS[d.state] ?? d.state}). It usually takes a minute or two; check with magic_get_deployment_status.`, data: { deployment: d } };
  },
};

const getBuildLogsTool: Tool = {
  name: "magic_get_build_logs",
  title: "Build log",
  description: "The build log of the website's latest deployment (or a given one), with secrets removed. Use it to work out why a deployment failed. Read-only.",
  input: z.object({ projectId, deploymentId: z.string().regex(/^dpl_[A-Za-z0-9]+$/).optional().describe("From magic_get_deployment_status; defaults to the latest.") }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 25_000,
  handler: async (args: { projectId: string; deploymentId?: string }, ctx) => {
    const r = await getBuildLogs(ctx.actor, args.projectId, args.deploymentId);
    const tail = r.lines.slice(-120);
    return {
      text: `Deployment ${r.deploymentId}: ${STATE_WORDS[r.state] ?? r.state}.\n${tail.length ? tail.join("\n") : "(no build output yet)"}`,
      data: { deploymentId: r.deploymentId, state: r.state, lines: tail },
    };
  },
};

// ── Stage 5: Supabase + approvals ───────────────────────────────────────────

const DB_WORDS: Record<DatabaseInfo["status"], string> = {
  creating: "being created",
  provisioning: "being set up by Supabase (usually a couple of minutes)",
  finishing: "finishing setup",
  ready: "ready",
  error: "needs attention",
};

function databaseLine(db: DatabaseInfo) {
  return `Database: Supabase project ${db.name}${db.organization ? ` (${db.organization})` : ""}, ${DB_WORDS[db.status]}${db.problem ? `. Problem: ${db.problem}` : ""}`;
}

function databaseText(db: DatabaseInfo) {
  const steps = Object.entries(db.steps).map(([k, v]) => `  ${v?.status === "done" ? "✓" : v?.status === "skipped" ? "–" : "!"} ${k}${v?.message && v.status !== "done" ? `: ${v.message}` : ""}`);
  return [databaseLine(db), db.apiUrl ? `Address: ${db.apiUrl}` : null, db.dashboardUrl ? `Supabase dashboard: ${db.dashboardUrl}` : null, steps.length ? "Setup steps:\n" + steps.join("\n") : null]
    .filter(Boolean)
    .join("\n");
}

const getDatabaseTool: Tool = {
  name: "magic_get_database",
  title: "Website's database",
  description: "The website's Supabase database: whether it exists, how far its setup has got, its address and dashboard link. Read-only (shows the last known state; magic_create_database moves an approved setup forward).",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: false,
  timeoutMs: 15_000,
  handler: async (args: { projectId: string }, ctx) => {
    const db = await getProjectDatabase(ctx.actor, args.projectId);
    if (!db) return { text: "This website has no database yet. If it needs one (sign-ups, bookings, orders), use magic_create_database.", data: { database: null } };
    return { text: databaseText(db), data: { database: db } };
  },
};

const createDatabaseTool: Tool = {
  name: "magic_create_database",
  title: "Set up the website's database",
  description:
    "Ask the user to approve creating the website's database in their own Supabase organization. This creates NOTHING by itself: Magic checks their Supabase plan, then returns a link where the user sees exactly what will be created and what it costs, and approves or rejects it. Share the link and wait. If the database already exists or was approved, calling this again continues its setup (Vercel settings, sign-in links, starter tables with row-level security) and reports progress.",
  input: z.object({
    projectId,
    organization: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional().describe("Supabase organization slug, only if the user connected more than one."),
  }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 55_000,
  handler: async (args: { projectId: string; organization?: string }, ctx) => {
    const existing = await getProjectDatabase(ctx.actor, args.projectId);
    if (existing) {
      if (!(await checkRateLimit(`magic-db-advance:${ctx.actor.accountId}`, 30, 600))) throw new ToolError("Checked very recently. Wait a minute and try again.");
      const db = (await advanceDatabase(ctx.actor, args.projectId)) ?? existing;
      return { text: databaseText(db) + (db.status === "ready" ? "" : "\nCheck again in a minute or two."), data: { database: db } };
    }
    if (!(await checkRateLimit(`magic-db-request:${ctx.actor.accountId}`, 10, 3600))) throw new ToolError("Too many database requests in the last hour. Try again later.");
    const { approval, plan, reused } = await requestDatabase(ctx.actor, args.projectId, { organizationSlug: args.organization });
    const url = approvalUrl(ctx.origin, approval.id);
    const text = [
      `Nothing has been created yet. ${reused ? "This request was already waiting for the user." : "Magic has prepared the request."}`,
      `Ask the user to review and approve it here: ${url}`,
      "What it will do:",
      ...plan.steps.map((s) => `• ${s}`),
      "Cost:",
      ...plan.costNotes.map((c) => `• ${c}`),
      "After they approve, call magic_get_approval (or magic_create_database again) to follow progress.",
    ].join("\n");
    return { text, data: { approvalId: approval.id, approvalUrl: url, plan: { ...plan, baseline: plan.baseline.map((b) => b.name) } } };
  },
};

const getSchemaTool: Tool = {
  name: "magic_get_database_schema",
  title: "Database tables",
  description: "The database's tables in the public schema, with their columns, whether row-level security is on, and their policies. Read-only (runs as Supabase's read-only user).",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 25_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-db-read:${ctx.actor.accountId}`, 40, 600))) throw new ToolError("Too many database reads in the last few minutes. Try again shortly.");
    const { tables } = await getDatabaseSchema(ctx.actor, args.projectId);
    const text = tables.length
      ? tables
          .map(
            (t) =>
              `${t.name} (${t.rlsEnabled ? "row-level security on" : "ROW-LEVEL SECURITY OFF"}; ${t.policies.length} policies)\n` +
              t.columns.map((c) => `  ${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join("\n") +
              (t.policies.length ? "\n" + t.policies.map((p) => `  policy “${p.name}” ${p.command} to ${p.roles.join(",")}${p.using ? ` using (${p.using})` : ""}${p.check ? ` check (${p.check})` : ""}`).join("\n") : "")
          )
          .join("\n\n")
      : "No tables in the public schema yet.";
    return { text, data: { tables } };
  },
};

const checkDbSecurityTool: Tool = {
  name: "magic_check_database_security",
  title: "Check database security",
  description: "Check row-level security on every table: tables anyone could read or change, locked tables, and rules that let signed-out visitors write. Records findings on the website's Security page. Changes nothing in the database.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 25_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-db-read:${ctx.actor.accountId}`, 40, 600))) throw new ToolError("Too many database reads in the last few minutes. Try again shortly.");
    const r = await checkDatabaseSecurity(ctx.actor, args.projectId);
    const serious = r.findings.filter((f) => f.severity !== "info");
    const text = [
      `Checked ${r.tables} table${r.tables === 1 ? "" : "s"}.`,
      serious.length ? `${serious.length} problem${serious.length === 1 ? "" : "s"} to fix:` : "No problems: every table has row-level security and no rule lets signed-out visitors change data.",
      ...r.findings.map((f) => `• [${f.severity}] ${f.title}. ${f.description}`),
      serious.length ? "To fix, write the SQL and propose it with magic_plan_migration." : null,
    ]
      .filter(Boolean)
      .join("\n");
    return { text, data: r as unknown as Record<string, unknown> };
  },
};

const planMigrationTool: Tool = {
  name: "magic_plan_migration",
  title: "Propose a database change",
  description:
    "Propose a change to the website's database (SQL). Magic reviews it in plain English (deleted data, tables without row-level security, weakened rules) and creates a request the user must approve on a link before anything runs. Nothing is applied by this tool. Every new table must enable row-level security and add policies. Keep changes small and idempotent where possible (if not exists).",
  input: z.object({
    projectId,
    name: z.string().trim().min(1).max(60).describe("Short snake_case name, e.g. add_bookings_table."),
    sql: z.string().min(1).max(50_000).describe("The exact SQL to run."),
    explanation: z.string().max(2000).optional().describe("One or two plain-English sentences on what it's for, shown to the user."),
  }),
  scope: "magic:write",
  readOnly: false,
  openWorld: false,
  timeoutMs: 25_000,
  handler: async (args: { projectId: string; name: string; sql: string; explanation?: string }, ctx) => {
    if (!(await checkRateLimit(`magic-migration-request:${ctx.actor.accountId}`, 20, 3600))) throw new ToolError("Too many database change requests in the last hour. Try again later.");
    const { approval, review, reused } = await requestMigration(ctx.actor, args.projectId, args);
    const url = approvalUrl(ctx.origin, approval.id);
    const text = [
      `Nothing has been applied. ${reused ? "This exact change was already waiting for approval." : "Magic reviewed the change:"}`,
      ...review.findings.map((f) => `• [${f.level}] ${f.message}`),
      review.createsTablesWithoutRls.length ? "Consider fixing the row-level security problems and proposing again before asking the user to approve." : null,
      `Ask the user to review and approve it here: ${url}`,
      "Then check the outcome with magic_get_approval.",
    ]
      .filter(Boolean)
      .join("\n");
    return { text, data: { approvalId: approval.id, approvalUrl: url, review } };
  },
};

const getApprovalTool: Tool = {
  name: "magic_get_approval",
  title: "Approval status",
  description: "Whether the user has approved, rejected or not yet decided a request (from magic_create_database or magic_plan_migration), and what happened when it ran. Read-only.",
  input: z.object({ approvalId: z.uuid().describe("From magic_create_database or magic_plan_migration.") }),
  scope: "magic:read",
  readOnly: true,
  openWorld: false,
  timeoutMs: 10_000,
  handler: async (args: { approvalId: string }, ctx) => {
    const a = await getApproval(ctx.actor, args.approvalId);
    const status = a.status === "pending" && isExpired(a) ? "expired" : a.status;
    const words: Record<string, string> = {
      pending: `Waiting for the user to decide at ${approvalUrl(ctx.origin, a.id)}.`,
      consumed: a.error ? `Approved, but it didn't complete: ${a.error}` : "Approved and carried out.",
      approved: "Approved.",
      rejected: "The user rejected this request. Don't ask again unless they want to.",
      expired: "This request expired before it was approved. Ask again only if the user still wants it.",
    };
    return { text: `${a.summary}\n${words[status] ?? status}`, data: { status, action: a.action, result: a.result, error: a.error, decidedAt: a.decided_at } };
  },
};

// ── Stage 6: setup workflow ─────────────────────────────────────────────────

const STEP_MARK: Record<string, string> = { completed: "✓", skipped: "–", failed: "✗", running: "…", retrying: "↻", queued: "·", pending: "·", cancelled: "×", awaiting_authorisation: "⏸", awaiting_approval: "⏸", awaiting_external_verification: "…" };

function setupText(s: SetupView, origin: string): string {
  const lines = s.steps.map((st) => {
    const detail = st.status === "failed" || st.status === "retrying" ? st.lastError ?? st.note : st.note;
    return `${STEP_MARK[st.status] ?? "·"} ${st.title}${detail ? `: ${detail}` : ""}${st.actionUrl && st.status.startsWith("awaiting_") ? ` (${st.actionUrl})` : ""}`;
  });
  const next: Record<string, string> = {
    awaiting_authorisation: "Setup is paused until the user connects the accounts listed above.",
    awaiting_approval: "Setup is paused until the user approves the request linked above. Don't approve on their behalf.",
    failed: "Setup stopped. Explain the problem in plain English; after it's fixed, magic_resume_setup continues from the step that stopped.",
    completed: "Setup is complete.",
    partially_complete: "Everything available today is set up; domain and email arrive in a later stage of Magic Setup.",
    cancelled: "The user stopped this setup.",
  };
  return [`Setup: ${s.statusLabel}`, ...lines, next[s.status] ?? "Setup is running; check again with magic_get_setup_status in a minute.", `Progress page: ${origin}/magic/projects/${s.projectId}`].join("\n");
}

function kick(workflowId: string) {
  after(async () => {
    try {
      await runDueJobs({ workflowId, budgetMs: 25_000, worker: "kick" });
    } catch {
      // The minute tick picks it up.
    }
  });
}

/** Something a setup may be waiting for changed: move that website's setup forward after responding. */
function nudgeAfter(accountId: string, projectId: string) {
  after(async () => {
    try {
      const id = await nudgeSetup(accountId, projectId);
      if (id) await runDueJobs({ workflowId: id, budgetMs: 25_000, worker: "kick" });
    } catch {
      // The minute tick picks it up.
    }
  });
}

const executeSetupTool: Tool = {
  name: "magic_execute_setup",
  title: "Start the automatic setup",
  description:
    "Start setting up the website end to end in the user's own accounts: GitHub repository with starter code, Supabase database (if needed), Vercel hosting, settings, deployment and checks. Call only after the user has seen magic_plan_setup and agreed. Steps that cost money or create a database pause and give the user an approval link; missing accounts pause with a link to connect them. Returns immediately; follow with magic_get_setup_status. Safe to call again: it returns the setup already running.",
  input: z.object({ projectId }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 20_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-setup-start:${ctx.actor.accountId}`, 10, 3600))) throw new ToolError("Too many setups started in the last hour. Try again later.");
    const { setup, started } = await startSetup(ctx.actor, args.projectId, { origin: ctx.origin });
    kick(setup.id);
    const missing = setup.status === "queued" ? await missingConnections(ctx.actor.accountId, (await getProjectSafe(ctx, args.projectId))!) : [];
    return {
      text: [
        started ? "Setup started. It runs in the background; the user can close the chat." : "A setup was already running for this website:",
        missing.length ? `It will pause until these are connected at ${ctx.origin}/magic/connect: ${missing.map((m) => m.provider).join(", ")}.` : null,
        setupText(setup, ctx.origin),
      ]
        .filter(Boolean)
        .join("\n"),
      data: { setup },
    };
  },
};

async function getProjectSafe(ctx: McpContext, projectId: string) {
  try {
    return (await getProject(ctx.actor, projectId)).setup_plan;
  } catch {
    return null;
  }
}

const getSetupStatusTool: Tool = {
  name: "magic_get_setup_status",
  title: "Setup progress",
  description: "Progress of the website's automatic setup: each step, what it's waiting for (with links for the user), and any problem. Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: false,
  timeoutMs: 10_000,
  handler: async (args: { projectId: string }, ctx) => {
    const s = await getSetupStatus(ctx.actor, args.projectId);
    if (!s) return { text: "Setup hasn't been started for this website. After the user agrees to the plan (magic_plan_setup), start it with magic_execute_setup.", data: { setup: null } };
    return { text: setupText(s, ctx.origin), data: { setup: s } };
  },
};

const resumeSetupTool: Tool = {
  name: "magic_resume_setup",
  title: "Resume the setup",
  description: "Continue a setup that stopped because of a problem (retries the step that stopped, asking for a new approval if one was rejected or expired), or check again now if it's waiting. Ask the user first if the problem needed them to do something.",
  input: z.object({ projectId }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 15_000,
  handler: async (args: { projectId: string }, ctx) => {
    const current = await getSetupStatus(ctx.actor, args.projectId);
    if (!current) throw new ToolError("Setup hasn't been started for this website. Use magic_execute_setup.");
    if (!(await checkRateLimit(`magic-setup-resume:${ctx.actor.accountId}`, 30, 600))) throw new ToolError("Resumed very recently. Wait a minute and check magic_get_setup_status.");
    const s = await resumeSetup(ctx.actor, current.id);
    kick(s.id);
    return { text: `Resumed.\n${setupText(s, ctx.origin)}`, data: { setup: s } };
  },
};

const verifyInfrastructureTool: Tool = {
  name: "magic_verify_infrastructure",
  title: "Verify the website's infrastructure",
  description: "Check every part of the website is reachable and linked: accounts connected, repository on GitHub, Vercel project and latest deployment, the live address answering, and the database. Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 40_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-verify:${ctx.actor.accountId}`, 20, 600))) throw new ToolError("Checked very recently. Try again in a minute.");
    // Strict ownership check (getProjectSafe would hide another workspace's id as "nothing set up").
    const plan = (await getProject(ctx.actor, args.projectId)).setup_plan;
    const [repo, hosting, db, missing] = await Promise.all([
      getProjectRepository(ctx.actor, args.projectId, { live: true }).catch(() => null),
      getProjectHosting(ctx.actor, args.projectId, { live: true }).catch(() => null),
      getProjectDatabase(ctx.actor, args.projectId).catch(() => null),
      plan ? missingConnections(ctx.actor.accountId, plan).catch(() => []) : Promise.resolve([]),
    ]);
    const checks: { name: string; ok: boolean; detail: string }[] = [];
    checks.push({ name: "Accounts", ok: !missing.length, detail: missing.length ? missing.map((m) => m.reason).join(" ") : "All needed accounts are connected." });
    checks.push({ name: "Repository", ok: !!repo && !repo.missing && repo.status === "active", detail: repo ? `${repo.fullName}${repo.missing ? " (GitHub no longer shows it)" : ""}` : "None yet." });
    const latest = hosting?.deployments?.find((d) => d.target === "production");
    checks.push({ name: "Hosting", ok: hosting?.status === "active" && latest?.state === "ready", detail: hosting ? `${hosting.name}: latest deployment ${latest?.state ?? "none"}` : "Not on Vercel yet." });
    const url = safeLiveUrl(hosting?.liveUrl, null);
    if (url) {
      const r = await httpCheck(url);
      checks.push({ name: "Live website", ok: r.ok, detail: `${url.origin} answered ${r.status || "nothing"}${r.protectedSite ? " (behind Vercel's login protection)" : ""}` });
    } else checks.push({ name: "Live website", ok: false, detail: "No live address yet." });
    if (plan && (plan.features.database || plan.features.auth)) checks.push({ name: "Database", ok: db?.status === "ready", detail: db ? `${db.name}: ${db.status}${db.problem ? ` (${db.problem})` : ""}` : "None yet." });
    const text = checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`).join("\n");
    return { text, data: { checks } };
  },
};

// ── Stage 7a: domains ──────────────────────────────────────────────────────

const domainArg = z.string().trim().min(3).max(253).describe("A domain name, e.g. mybakery.com");

const checkDomainAvailabilityTool: Tool = {
  name: "magic_check_domain_availability",
  title: "Is a domain available?",
  description:
    "Check whether a domain can be registered through the user's Vercel account, and its first-year and renewal price. Read-only. Buying always happens on the website's Domains page in Magic Setup, where the user enters the registration details and approves the exact price; share the link this returns. Never ask the user for their address or phone number in chat.",
  input: z.object({ projectId, domain: domainArg }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 20_000,
  handler: async (args: { projectId: string; domain: string }, ctx) => {
    if (!(await checkRateLimit(`magic-domain-search:${ctx.actor.accountId}`, 30, 600))) throw new ToolError("Checked many domains very recently. Wait a minute and try again.");
    await getProject(ctx.actor, args.projectId);
    const a = await checkDomainAvailability(ctx.actor, args.domain);
    const page = `${ctx.origin}/magic/projects/${args.projectId}/domains`;
    const text = !a.available
      ? a.note ?? `${a.domain} isn't available.`
      : a.canBuyHere && a.price !== null
        ? `${a.domain} is available: $${a.price.toFixed(2)} for the first year${a.renewalPrice ? `, then $${a.renewalPrice.toFixed(2)}/year` : ""}, charged to the user's Vercel account. To buy it, the user opens ${page}, enters the owner's contact details and approves the purchase. Nothing is bought until they approve.`
        : `${a.domain} is available, but ${a.note ?? "Magic can't buy it."}`;
    return { text, data: { availability: a, domainsPage: page } };
  },
};

const connectDomainTool: Tool = {
  name: "magic_connect_domain",
  title: "Connect a domain",
  description:
    "Connect a domain the user already owns to the website on Vercel: adds it (and www, redirecting to the main address) to the website's Vercel project, then reports exactly which DNS records the user must add at their DNS provider. It never changes existing DNS records; on Vercel DNS it only adds a missing record when nothing else uses that name. The website must already be on Vercel. Safe to repeat.",
  input: z.object({
    projectId,
    domain: domainArg,
    mainAddress: z.enum(["apex", "www"]).optional().describe("Which address is the main one; the other redirects to it. Default: the bare domain (apex)."),
  }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 55_000,
  handler: async (args: { projectId: string; domain: string; mainAddress?: "apex" | "www" }, ctx) => {
    if (!(await checkRateLimit(`magic-domain-connect:${ctx.actor.accountId}`, 20, 3600))) throw new ToolError("Too many domain changes in the last hour. Try again later.");
    const ov = await connectDomain(ctx.actor, args.projectId, args.domain, { prefer: args.mainAddress ?? "apex" });
    nudgeAfter(ctx.actor.accountId, args.projectId);
    const page = `${ctx.origin}/magic/projects/${args.projectId}/domains`;
    return { text: `${describeDomains(ov)}\n\nThe Domains page (${page}) shows the records with copy buttons and keeps checking. DNS changes can take a few hours to show up.`, data: { domains: ov.domains, allLive: ov.allLive, domainsPage: page } };
  },
};

const checkDnsTool: Tool = {
  name: "magic_check_dns",
  title: "Check the website's domains",
  description:
    "Check each of the website's domains with Vercel: whether it's connected, which DNS records are still missing (exact type, name and value), and whether HTTPS works. Also follows up any domain purchase in progress.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 55_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-domain-check:${ctx.actor.accountId}`, 40, 600))) throw new ToolError("Checked very recently. Wait a minute and try again.");
    const ov = ctx.actor.canWrite ? await checkDomains(ctx.actor, args.projectId) : await getProjectDomains(ctx.actor, args.projectId);
    const orders = ov.orders.length ? `\nPurchases: ${ov.orders.map((o) => `${o.domain} (${o.status})`).join(", ")}` : "";
    return { text: describeDomains(ov) + orders, data: { domains: ov.domains, orders: ov.orders, allLive: ov.allLive } };
  },
};


function emailText(v: EmailView, page: string): string {
  if (!v.available) return "Email sending (Resend) isn't switched on in Magic Setup.";
  if (!v.connected) return `${v.connectionProblem ?? "Resend isn't connected."} The user connects it on the Connections page.`;
  if (!v.configured) return `Email isn't set up yet.${v.suggestedDomain ? ` Suggested sending domain: ${v.suggestedDomain}.` : " The website needs its own domain first."} Call magic_configure_email to start.`;
  const missing = v.records.filter((r) => r.required && r.state !== "verified");
  const lines = [
    `Sending domain: ${v.domain} (from ${v.fromAddress}). ${v.statusText ?? ""}`,
    `Checks: SPF ${v.spf}, DKIM ${v.dkim}, DMARC ${v.dmarc}.`,
    ...(missing.length ? ["Records still needed:", ...missing.map((r) => `  ${r.type} ${r.host} → ${r.value}${r.priority !== null ? ` (priority ${r.priority})` : ""}`)] : []),
    ...Object.entries(v.steps).map(([k, st]) => `${k}: ${st?.status}${st?.message ? ` (${st.message})` : ""}`),
    v.lastError ? `Problem: ${v.lastError}` : "",
    v.complete ? "Email is fully set up." : `The Email page (${page}) shows the records with copy buttons and keeps checking.`,
  ];
  return lines.filter(Boolean).join("\n");
}

const configureEmailTool: Tool = {
  name: "magic_configure_email",
  title: "Set up email sending",
  description:
    "Set up transactional email for the website through the user's own Resend account: registers the sending domain at Resend (default: the website's own domain), shows the exact SPF/DKIM records, adds them automatically when the domain's DNS is on Vercel (never replacing existing records), and asks Resend to verify. Once verified it creates a sending-only API key limited to that domain, saves it as the website's RESEND_API_KEY on Vercel (secret; never shown), routes the database's sign-in emails through Resend if the website has user accounts (unless another email server is already set), and sends one test email to the account owner. Resend must be connected. Safe to repeat: it continues where it left off.",
  input: z.object({
    projectId,
    domain: domainArg.optional().describe("Domain to send from, e.g. mybakery.com. Default: the website's main domain."),
    fromLocal: z.string().trim().max(64).optional().describe("The part before the @ in the From address. Default: hello."),
    fromName: z.string().trim().max(80).optional().describe("The sender name people see. Default: the website's name."),
    region: z.enum(["us-east-1", "eu-west-1", "sa-east-1", "ap-northeast-1"]).optional().describe("Where Resend sends from. Default us-east-1; use eu-west-1 for European audiences."),
  }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 55_000,
  handler: async (args: { projectId: string; domain?: string; fromLocal?: string; fromName?: string; region?: string }, ctx) => {
    if (!(await checkRateLimit(`magic-email-setup:${ctx.actor.accountId}`, 15, 3600))) throw new ToolError("Too many email changes in the last hour. Try again later.");
    const current = await getProjectEmail(ctx.actor, args.projectId);
    const changing = args.domain || args.fromLocal || args.fromName || args.region || !current.configured;
    const v = changing ? await configureEmail(ctx.actor, args.projectId, args) : await checkEmail(ctx.actor, args.projectId);
    nudgeAfter(ctx.actor.accountId, args.projectId);
    const page = `${ctx.origin}/magic/projects/${args.projectId}/email`;
    return { text: emailText(v, page), data: { ...describeEmail(v), emailPage: page } };
  },
};

const verifyEmailDomainTool: Tool = {
  name: "magic_verify_email_domain",
  title: "Check email records",
  description:
    "Check the website's sending domain with Resend and public DNS: SPF, DKIM and DMARC status and exactly which records are still missing. Changes nothing outside Magic (use magic_configure_email to add records or finish setup).",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 30_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-email-check:${ctx.actor.accountId}`, 40, 600))) throw new ToolError("Checked very recently. Wait a minute and try again.");
    const v = ctx.actor.canWrite ? await checkEmail(ctx.actor, args.projectId, { readOnly: true }) : await getProjectEmail(ctx.actor, args.projectId);
    const page = `${ctx.origin}/magic/projects/${args.projectId}/email`;
    return { text: emailText(v, page), data: describeEmail(v) };
  },
};

const sendTestEmailTool: Tool = {
  name: "magic_send_test_email",
  title: "Send a test email",
  description: "Send a test email from the website's verified sending domain to the account owner, using the website's own sending key. Only works once the domain is verified.",
  input: z.object({ projectId }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 45_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-email-test:${ctx.actor.accountId}`, 5, 3600))) throw new ToolError("That's a lot of test emails. Wait a while before sending another.");
    const v = await sendTestEmail(ctx.actor, args.projectId);
    return { text: v.steps.test_email?.message ?? "Test email sent.", data: { lastTestSentAt: v.lastTestSentAt } };
  },
};

// ── Stage 8a: maintenance ───────────────────────────────────────────────────

const REPAIR_KINDS = ["redeploy", "rollback", "undo_rollback", "restore_database", "continue_database_setup", "recheck_domains", "recheck_email", "resume_setup", "reconnect"] as const;

function healthPage(origin: string, projectId: string) {
  return `${origin}/magic/projects/${projectId}/health`;
}

function repairLines(repairs: PlannedRepair[]): string[] {
  if (!repairs.length) return ["No repairs needed."];
  const how: Record<PlannedRepair["mode"], string> = { auto: "Magic can do this now", approval: "needs the user's approval", manual: "only the user can do this" };
  return ["Suggested repairs:", ...repairs.map((r) => `- ${r.kind} — ${r.title} (${how[r.mode]}). ${r.explain}`)];
}

const healthCheckTool: Tool = {
  name: "magic_health_check",
  title: "Check the website's health",
  description:
    "Run a health check across everything the website uses: connected accounts, the GitHub repository, Vercel hosting (latest deployment, rollbacks), the live address, each domain and its HTTPS, the Supabase database (paused? services healthy? size) and email. Reads only from the platforms; records the result in Magic. Use for \"Magic Check\".",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 55_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-health:${ctx.actor.accountId}`, 20, 600))) throw new ToolError("Checked very recently. Try again in a minute.");
    const report = await runHealthCheck(ctx.actor, args.projectId);
    const repairs = planRepairs(report.checks);
    return {
      text: [describeHealth(report), ...(repairs.length ? repairLines(repairs) : []), `Health page: ${healthPage(ctx.origin, args.projectId)}`].join("\n"),
      data: { report, repairs },
    };
  },
};

const diagnoseTool: Tool = {
  name: "magic_diagnose",
  title: "Diagnose a problem",
  description:
    "Work out why something is wrong. Runs a fresh health check, focuses on the parts the user's description points at, reads the failed build's log for known causes (missing package, type error, missing setting…) and groups recent runtime errors from the live version. Returns evidence and suggested repairs; changes nothing outside Magic. Pass the user's own words as `problem`.",
  input: z.object({ projectId, problem: z.string().trim().max(500).optional().describe("The user's description, e.g. \"sign-up emails never arrive\".") }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 58_000,
  handler: async (args: { projectId: string; problem?: string }, ctx) => {
    if (!(await checkRateLimit(`magic-diagnose:${ctx.actor.accountId}`, 10, 600))) throw new ToolError("Diagnosed very recently. Try again in a minute.");
    const d = await diagnose(ctx.actor, args.projectId, args.problem);
    const lines: string[] = [`Overall: ${STATUS_WORD[d.report.overall]}`];
    if (d.areas.length) lines.push(`The description points at: ${d.areas.join(", ")}.`);
    lines.push(...(d.focus.length ? d.focus.map((c) => `${STATUS_MARK[c.status]} ${c.title}: ${c.detail}`) : ["Every check passed."]));
    if (d.buildClues.length) lines.push(`Failed build ${d.buildDeploymentId}:`, ...d.buildClues.map((c) => `- ${c.title}. ${c.hint}\n  Log: ${c.line}`));
    if (d.runtime?.errors.length) lines.push(`Runtime errors (${d.runtime.note}):`, ...d.runtime.errors.map((e) => `- ×${e.count} ${e.message}${e.paths.length ? ` (on ${e.paths.join(", ")})` : ""}`));
    else if (d.runtime) lines.push(d.runtime.note);
    else if (d.runtimeProblem) lines.push(`Runtime logs: ${d.runtimeProblem}`);
    lines.push(...repairLines(d.repairs));
    lines.push("If the cause is in the website's code, fix it in the repository and push; Vercel publishes automatically (unless the site is rolled back).");
    return { text: lines.join("\n"), data: { overall: d.report.overall, areas: d.areas, focus: d.focus, buildClues: d.buildClues, runtime: d.runtime, repairs: d.repairs } };
  },
};

const planRepairTool: Tool = {
  name: "magic_plan_repair",
  title: "Plan repairs",
  description:
    "List what Magic can do about the website's current problems, based on a health check from the last 10 minutes (or a fresh one). Each repair says whether Magic can do it now, needs the user's approval (rollback, undo rollback, waking a paused database) or only the user can do it (reconnecting an account). Changes nothing; carry repairs out with magic_execute_repair after the user agrees.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 55_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-health:${ctx.actor.accountId}`, 20, 600))) throw new ToolError("Checked very recently. Try again in a minute.");
    const { report, repairs } = await planRepair(ctx.actor, args.projectId);
    return { text: [`Based on the health check at ${report.checkedAt}: ${STATUS_WORD[report.overall]}.`, ...repairLines(repairs)].join("\n"), data: { checkedAt: report.checkedAt, repairs } };
  },
};

const executeRepairTool: Tool = {
  name: "magic_execute_repair",
  title: "Carry out repairs",
  description:
    "Carry out repairs from magic_plan_repair that the user agreed to. A fresh health check decides what's still needed; anything not needed is skipped. Safe repairs (publish again, finish database setup, re-check domain or email, continue the setup) run now. Rollback, undo rollback and waking a database only create an approval request: give the user the link and never say it's done until magic_get_approval says so. Ask the user before calling.",
  input: z.object({
    projectId,
    repairs: z.array(z.enum(REPAIR_KINDS)).min(1).max(6).describe("Repair kinds from magic_plan_repair."),
    deploymentId: z.string().regex(/^dpl_[A-Za-z0-9]+$/).optional().describe("For rollback only: which earlier deployment (default: the previous working one)."),
  }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 58_000,
  handler: async (args: { projectId: string; repairs: RepairKind[]; deploymentId?: string }, ctx) => {
    if (!(await checkRateLimit(`magic-repair:${ctx.actor.accountId}`, 10, 3600))) throw new ToolError("Too many repairs in the last hour. Try again later.");
    const { results } = await executeRepairs(ctx.actor, args.projectId, args.repairs, { origin: ctx.origin, deploymentId: args.deploymentId });
    if (results.some((r) => r.kickSetup)) nudgeAfter(ctx.actor.accountId, args.projectId);
    const mark: Record<string, string> = { done: "✓", approval_needed: "⏸", manual: "→", not_needed: "–", failed: "✗" };
    return {
      text: results.map((r) => `${mark[r.outcome]} ${r.message}${r.approvalUrl ? ` Approve here: ${r.approvalUrl}` : ""}`).join("\n"),
      data: { results },
    };
  },
};

const getRuntimeErrorsTool: Tool = {
  name: "magic_get_runtime_errors",
  title: "Recent runtime errors",
  description: "Recent errors from the live website's server code (Vercel runtime logs for the live deployment), grouped by message with counts and the pages they happened on. Messages are redacted. Read-only.",
  input: z.object({ projectId, deploymentId: z.string().regex(/^dpl_[A-Za-z0-9]+$/).optional().describe("Default: the version that's live now.") }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 30_000,
  handler: async (args: { projectId: string; deploymentId?: string }, ctx) => {
    if (!(await checkRateLimit(`magic-runtime:${ctx.actor.accountId}`, 20, 600))) throw new ToolError("Checked very recently. Try again in a minute.");
    const v = await getRuntimeErrors(ctx.actor, args.projectId, { deploymentId: args.deploymentId });
    const text = v.errors.length
      ? [`${v.errors.length} kind${v.errors.length === 1 ? "" : "s"} of error in ${v.linesRead} log lines (${v.deploymentId}).`, ...v.errors.map((e) => `- ×${e.count} [${e.level}${e.statuses.length ? ` ${e.statuses.join("/")}` : ""}] ${e.message}${e.paths.length ? ` — ${e.paths.join(", ")}` : ""}`), v.note].join("\n")
      : `No errors found. ${v.note}`;
    return { text, data: v };
  },
};

const getDatabaseHealthTool: Tool = {
  name: "magic_get_database_health",
  title: "Database health",
  description: "The Supabase database's live status: running or paused, whether its services (database, sign-in, API, storage) are healthy, and its size. Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 25_000,
  handler: async (args: { projectId: string }, ctx) => {
    const h = await getDatabaseHealth(ctx.actor, args.projectId);
    if (!h) return { text: "This website doesn't have a database yet.", data: { database: null } };
    const svc = h.services.length ? h.services.map((s) => `${s.name}: ${s.status === "ACTIVE_HEALTHY" ? "healthy" : s.status === "COMING_UP" ? "starting" : s.status === "UNHEALTHY" ? "not working" : "unknown"}${s.error ? ` (${s.error})` : ""}`).join(", ") : "not checked";
    const state = h.state === "paused" ? "paused (use magic_plan_repair → restore_database to ask the user to wake it)" : h.state === "ready" ? "running" : (h.providerStatus ?? "unknown");
    return { text: `${h.name}: ${state}. Services: ${svc}.${h.sizeBytes !== null ? ` Size: ${(h.sizeBytes / 1048576).toFixed(1)} MB.` : ""}`, data: h };
  },
};

const rollbackTool: Tool = {
  name: "magic_rollback_deployment",
  title: "Roll back the live website",
  description:
    "Ask the user to approve putting an earlier working version back on the live website (default: the previous one), or with undo=true, to undo a rollback (put the newest working version back and turn automatic publishing on again). Creates an approval request only; nothing changes until the user approves at the link. After a rollback Vercel stops publishing new code until it's undone; tell the user. Free Hobby plans can only go back one version.",
  input: z.object({
    projectId,
    deploymentId: z.string().regex(/^dpl_[A-Za-z0-9]+$/).optional().describe("Which earlier deployment to go back to (from magic_get_deployment_status). Default: the previous working one."),
    undo: z.boolean().optional().describe("true to undo a rollback instead."),
  }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 30_000,
  handler: async (args: { projectId: string; deploymentId?: string; undo?: boolean }, ctx) => {
    if (!(await checkRateLimit(`magic-rollback:${ctx.actor.accountId}`, 10, 3600))) throw new ToolError("Too many rollback requests in the last hour. Try again later.");
    const { approval, reused, plan } = await requestProductionChange(ctx.actor, args.projectId, { mode: args.undo ? "promote" : "rollback", deploymentId: args.deploymentId });
    const url = approvalUrl(ctx.origin, approval.id);
    return {
      text: [`${reused ? "This request was already waiting" : "Approval requested"}: ${approval.summary}.`, ...plan.warnings.map((w) => `Note: ${w}`), `Nothing has changed yet. The user approves here: ${url}`, "Check the result with magic_get_approval."].join("\n"),
      data: { approvalId: approval.id, approvalUrl: url, plan },
    };
  },
};

// ── Stage 8b: DNS moves, redirects, security, backups, costs ────────────────

const recordLine = (r: { type: string; name: string; value: string; priority?: number }) => `${r.type} ${r.name || "@"} → ${r.value}${r.priority != null ? ` (priority ${r.priority})` : ""}`;

function approvalText(reused: boolean, summary: string, url: string, extra: string[] = []): string {
  return [`${reused ? "This request was already waiting" : "Approval requested"}: ${summary}.`, ...extra, `Nothing has changed yet. The user approves here: ${url}`, "Check the result with magic_get_approval."].join("\n");
}

const planNameserverTool: Tool = {
  name: "magic_plan_nameserver_migration",
  title: "Plan a move to Vercel DNS",
  description:
    "Snapshot the domain's DNS records from public DNS (saved in Magic) and plan an optional move of the domain's nameservers to Vercel, listing every record that must be copied first. If the domain already uses Vercel's nameservers, compares what's served now with the last snapshot from before the move and lists anything lost (email records first). Changes nothing on any provider. Public DNS can't list every record: tell the user to compare with their DNS host's list.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 45_000,
  handler: async (args: { projectId: string }, ctx) => {
    const p = await planNameserverMove(ctx.actor, args.projectId);
    const lines = [`${p.apex}: nameservers ${p.nameservers.join(", ")}${p.onVercelDns ? " (Vercel)" : ""}. Snapshot saved with ${p.snapshot?.records.length ?? 0} records.`];
    if (p.onVercelDns) {
      if (!p.check) lines.push("No pre-move snapshot exists, so Magic can't tell whether anything was lost.");
      else if (!p.check.missing.length) lines.push(`Everything in the snapshot from ${p.check.baselineAt.slice(0, 10)} is still served.`);
      else lines.push(`Missing compared with ${p.check.baselineAt.slice(0, 10)} (${p.check.critical.length} critical):`, ...p.check.missing.slice(0, 20).map((r) => `- ${recordLine(r)}`));
    } else if (p.plan) {
      lines.push(`To copy to Vercel DNS before switching (${p.plan.copy.length}):`, ...p.plan.copy.slice(0, 30).map((r) => `- ${recordLine(r)}`));
      if (p.plan.skipped.length) lines.push("Not copied:", ...p.plan.skipped.slice(0, 10).map((s) => `- ${recordLine(s.record)}: ${s.reason}`));
      lines.push(...p.plan.warnings.map((w) => `Note: ${w}`), "Next: magic_prepare_dns_move asks the user to approve copying the records. The nameserver switch itself is done by the user at their registrar.");
    }
    lines.push(...p.limits.map((l) => `Limit: ${l}`));
    return { text: lines.join("\n"), data: p };
  },
};

const prepareDnsMoveTool: Tool = {
  name: "magic_prepare_dns_move",
  title: "Prepare the domain on Vercel DNS",
  description:
    "Ask the user to approve adding the domain to Vercel DNS and copying its snapshotted records there, so nothing breaks when they later switch nameservers at their registrar. Existing Vercel records are never replaced. Creates an approval request only. The nameserver switch is NOT done by Magic: after approval, give the user the Vercel nameservers (from magic_get_approval's result) and tell them to change them at their registrar, then run magic_plan_nameserver_migration again to check nothing was lost.",
  input: z.object({ projectId }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 45_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-dns-approval:${ctx.actor.accountId}`, 10, 3600))) throw new ToolError("Too many DNS requests in the last hour. Try again later.");
    const { approval, reused, plan } = await requestDnsZonePrep(ctx.actor, args.projectId);
    const url = approvalUrl(ctx.origin, approval.id);
    return { text: approvalText(reused, approval.summary, url, plan.warnings.map((w) => `Note: ${w}`)), data: { approvalId: approval.id, approvalUrl: url, plan } };
  },
};

const replaceDnsRecordsTool: Tool = {
  name: "magic_replace_dns_records",
  title: "Replace records that block the website",
  description:
    "For a domain on Vercel DNS: find existing address records (A/AAAA/ALIAS/CNAME) that stop the website's addresses working, and ask the user to approve replacing them. Magic saves a snapshot first and refuses to run if a record changed in the meantime. Creates an approval request only. With list_only=true, just lists the conflicts.",
  input: z.object({ projectId, list_only: z.boolean().optional() }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 30_000,
  handler: async (args: { projectId: string; list_only?: boolean }, ctx) => {
    if (args.list_only) {
      const { apex, conflicts } = await listDnsConflicts(ctx.actor, args.projectId);
      return { text: conflicts.length ? [`Records in the way on ${apex}:`, ...conflicts.map((c) => `- ${c.fqdn}: ${c.existing.type} ${c.existing.value} (needs ${c.wanted.type} ${c.wanted.value})`)].join("\n") : `Nothing is in the way on ${apex}.`, data: { apex, conflicts } };
    }
    if (!(await checkRateLimit(`magic-dns-approval:${ctx.actor.accountId}`, 10, 3600))) throw new ToolError("Too many DNS requests in the last hour. Try again later.");
    const { approval, reused, fixes } = await requestRecordFix(ctx.actor, args.projectId);
    const url = approvalUrl(ctx.origin, approval.id);
    return { text: approvalText(reused, approval.summary, url, fixes.map((f) => `- ${f.fqdn}: ${f.action === "update" ? `${f.type} ${f.value} → ${f.new_type} ${f.new_value}` : `delete ${f.type} ${f.value}`}`)), data: { approvalId: approval.id, approvalUrl: url, fixes } };
  },
};

const configureRedirectsTool: Tool = {
  name: "magic_configure_redirects",
  title: "Choose the main address",
  description:
    "Ask the user to approve making one connected address the main one (e.g. www.example.com or example.com); the other of the pair redirects to it with a 308 permanent redirect (or 301 with permanent=false, for older clients). Creates an approval request only.",
  input: z.object({ projectId, primary: z.string().min(3).max(253).describe("The address that should serve the website, e.g. www.example.com."), permanent: z.boolean().optional() }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 30_000,
  handler: async (args: { projectId: string; primary: string; permanent?: boolean }, ctx) => {
    if (!(await checkRateLimit(`magic-dns-approval:${ctx.actor.accountId}`, 10, 3600))) throw new ToolError("Too many DNS requests in the last hour. Try again later.");
    const { approval, reused, items } = await requestRedirects(ctx.actor, args.projectId, { primary: args.primary, permanent: args.permanent });
    const url = approvalUrl(ctx.origin, approval.id);
    return { text: approvalText(reused, approval.summary, url), data: { approvalId: approval.id, approvalUrl: url, items } };
  },
};

const securityAuditTool: Tool = {
  name: "magic_security_audit",
  title: "Security audit",
  description:
    "Check security across the website's services: the repository (public? vulnerability alerts?), Vercel settings (secrets exposed via NEXT_PUBLIC_, plain-text secrets, open preview links), Supabase (security advisor, sign-up and password rules, row-level security), the live site's security headers, and the email domain's DMARC/SPF. Findings are recorded on the Security page. Sources that couldn't be checked are listed as such, never assumed fine. Changes nothing on any provider.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 60_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-audit:${ctx.actor.accountId}`, 20, 3600))) throw new ToolError("Too many audits in the last hour. Try again later.");
    const a = await runSecurityAudit(ctx.actor, args.projectId);
    const lines = [
      a.headline,
      ...a.findings.slice(0, 25).map((f) => `- [${f.severity}] ${f.title}: ${f.description}`),
      "Checked:",
      ...a.sources.map((s) => `- ${s.label}: ${s.status}${s.note ? ` (${s.note})` : ""}`),
      `Details: ${ctx.origin}/magic/projects/${args.projectId}/security`,
    ];
    return { text: lines.join("\n"), data: a };
  },
};

const createBackupTool: Tool = {
  name: "magic_create_backup",
  title: "Save a configuration snapshot",
  description:
    "Save a Magic configuration snapshot of the website: connected domains and redirects, DNS records, Vercel setting NAMES (never their values), the live deployment, the latest commit and the database's table layout. This is not a copy of the database's data: Supabase backs up data itself (see magic_list_backups). Changes nothing on any provider.",
  input: z.object({ projectId }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 60_000,
  handler: async (args: { projectId: string }, ctx) => {
    if (!(await checkRateLimit(`magic-backup:${ctx.actor.accountId}`, 20, 3600))) throw new ToolError("Too many snapshots in the last hour. Try again later.");
    const b = await createConfigSnapshot(ctx.actor, args.projectId);
    return { text: [`Saved: ${b.summary}.`, ...b.parts.filter((p) => p.status !== "saved").map((p) => `- ${p.key}: ${p.status}${p.note ? ` (${p.note})` : ""}`)].join("\n"), data: b };
  },
};

const listBackupsTool: Tool = {
  name: "magic_list_backups",
  title: "Backups",
  description: "Magic configuration snapshots, plus the database's own Supabase backups (daily backups or point-in-time recovery, depending on the plan). Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 30_000,
  handler: async (args: { projectId: string }, ctx) => {
    const o = await listBackups(ctx.actor, args.projectId);
    const lines = [o.snapshots.length ? `Configuration snapshots (${o.snapshots.length}):` : "No configuration snapshots yet (magic_create_backup saves one).", ...o.snapshots.slice(0, 10).map((s) => `- ${s.createdAt.slice(0, 16).replace("T", " ")}: ${s.summary ?? s.kind} [${s.id}]`)];
    if (o.database) lines.push(`Database ${o.database.name}${o.database.plan ? ` (Supabase ${o.database.plan} plan)` : ""}: ${o.database.note}`, ...o.database.backups.slice(0, 5).map((b) => `- ${b.insertedAt.slice(0, 16).replace("T", " ")} ${b.status.toLowerCase()}`));
    else if (o.databaseProblem) lines.push(o.databaseProblem);
    return { text: lines.join("\n"), data: o };
  },
};

const planRestoreTool: Tool = {
  name: "magic_plan_restore",
  title: "Plan a restore",
  description:
    "Every way to put things back, and what each takes: an earlier website version (magic_rollback_deployment), the database (point-in-time recovery via magic_restore_database when enabled, otherwise Supabase's dashboard or a CLI dump), and settings compared with a configuration snapshot (manual steps). Changes nothing.",
  input: z.object({ projectId, snapshotId: z.uuid().optional().describe("Compare with this configuration snapshot (default: the newest).") }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 60_000,
  handler: async (args: { projectId: string; snapshotId?: string }, ctx) => {
    const r = await planRestore(ctx.actor, args.projectId, { snapshotId: args.snapshotId });
    const lines = r.options.flatMap((o) => [`${o.title} (${o.how === "approval" ? "Magic can do this with the user's approval" : o.how === "manual" ? "the user does this" : "not available"}):`, ...o.steps.map((s) => `- ${s}`), ...(o.link ? [`  ${o.link}`] : [])]);
    return { text: lines.length ? lines.join("\n") : "Nothing to restore from yet: connect hosting or a database first.", data: r };
  },
};

const restoreDatabaseTool: Tool = {
  name: "magic_restore_database",
  title: "Restore the database to an earlier moment",
  description:
    "Ask the user to approve restoring the Supabase database to an exact earlier moment (point-in-time recovery; only when PITR is enabled, see magic_plan_restore for the window). Everything written after that moment is permanently lost and the database is offline while it restores: make sure the user understands. Creates an approval request only.",
  input: z.object({ projectId, time: z.iso.datetime({ offset: true }).describe("The moment to restore to, ISO 8601 with time zone, e.g. 2026-12-12T09:30:00Z.") }),
  scope: "magic:write",
  readOnly: false,
  openWorld: true,
  timeoutMs: 30_000,
  handler: async (args: { projectId: string; time: string }, ctx) => {
    if (!(await checkRateLimit(`magic-restore:${ctx.actor.accountId}`, 5, 3600))) throw new ToolError("Too many restore requests in the last hour. Try again later.");
    const { approval, reused } = await requestPitrRestore(ctx.actor, args.projectId, { targetUnix: Math.floor(new Date(args.time).getTime() / 1000) });
    const url = approvalUrl(ctx.origin, approval.id);
    const warnings = Array.isArray(approval.plan.warnings) ? (approval.plan.warnings as string[]) : [];
    return { text: approvalText(reused, approval.summary, url, warnings.map((w) => `Warning: ${w}`)), data: { approvalId: approval.id, approvalUrl: url } };
  },
};

const getCostsTool: Tool = {
  name: "magic_get_costs",
  title: "Costs",
  description: "What the website costs, as far as the providers actually report: Vercel's charges this month for this project (if the user's role can see billing), the Supabase plan, domain purchase and renewal prices, and links for the rest. Never estimates. Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  openWorld: true,
  timeoutMs: 40_000,
  handler: async (args: { projectId: string }, ctx) => {
    const c = await getCosts(ctx.actor, args.projectId);
    const lines = [
      `Since ${c.period.from.slice(0, 10)}:`,
      ...c.items.map((i) => `- ${i.label}: ${i.kind === "known" && i.amount != null ? `${formatMoney(i.amount, i.currency ?? "USD")}. ` : ""}${i.detail}${i.link ? ` (${i.link})` : ""}`),
      ...c.caveats.map((x) => `Note: ${x}`),
    ];
    return { text: lines.join("\n"), data: c };
  },
};

const getBillingTool: Tool = {
  name: "magic_get_billing",
  title: "Plan and usage",
  description:
    "The workspace's Magic Setup plan: websites used against the limit, which features it includes, subscription status and this month's usage. Plan changes happen only on the Billing page, by the workspace owner; Claude can't change the plan or take payment. Read-only.",
  input: z.object({}),
  scope: "magic:read",
  readOnly: true,
  handler: async (_args: Record<string, never>, ctx) => {
    const b = await getBillingSummary(ctx.actor);
    const lines = [
      `Plan: ${b.plan.name} (${b.plan.priceMonthlyUsd === 0 ? "free" : `$${b.plan.priceMonthlyUsd}/month`}). Websites: ${b.projects} of ${b.plan.maxProjects}.`,
      b.overLimit ? `Over the website limit by ${b.overLimit}: existing websites keep working, but no new ones can be added until within the limit.` : null,
      b.subscription ? `Subscription: ${b.subscription.status.replace("_", " ")}${b.subscription.renews ? `, ${b.subscription.cancelAtPeriodEnd ? "ends" : "renews"} ${b.subscription.renews.slice(0, 10)}` : ""}.` : null,
      b.comp ? `Complimentary ${b.comp.plan} plan${b.comp.until ? ` until ${b.comp.until.slice(0, 10)}` : ""}.` : null,
      b.billingLive ? null : "Paid plans aren't open yet, so every feature is available during early access.",
      `Includes: ${b.features.join(", ")}.`,
      b.locked.length ? `Not on this plan: ${b.locked.join(", ")}.` : null,
      b.usage.length ? `This month: ${b.usage.map((u) => `${u.label} ${u.total}`).join("; ")}.` : "No usage recorded this month.",
      `Change plan (owner only): ${ctx.origin}/magic/billing`,
    ].filter(Boolean);
    return { text: lines.join("\n"), data: b };
  },
};

const getPaymentsStatusTool: Tool = {
  name: "magic_get_payments_status",
  title: "Payments status",
  description:
    "Whether a website has Stripe keys on its Vercel project: the Stripe account name, test or live mode and which setting names are present. Never returns keys. Keys are added only by a person on the website's Payments page; never ask the user to paste keys into the chat. Read-only.",
  input: z.object({ projectId }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { projectId: string }, ctx) => {
    const s = await getPaymentsStatus(ctx.actor, args.projectId);
    const link = `${ctx.origin}/magic/projects/${args.projectId}/payments`;
    const text = s.account
      ? `Stripe is set up: ${s.account.name ?? "Stripe account"}, ${s.account.mode} mode (${s.account.keyKind}). Settings on Vercel: ${[...new Set(s.envNames.map((e) => e.name))].join(", ") || "none recorded"}. Change keys at ${link}`
      : s.onVercel
        ? `Stripe isn't set up for this website. The user adds their keys at ${link} (don't ask for keys in the chat). Test mode first.`
        : `Stripe isn't set up, and the website isn't on Vercel yet. Put it on Vercel first, then add keys at ${link}.`;
    return { text, data: { ...s, link } };
  },
};

const IMPLEMENTED: Tool[] = [
  magicStart,
  getOnboardingStatus,
  updateRequirementsTool,
  getConnectionLinks,
  listProjectsTool,
  createProject,
  getProjectTool,
  getProjectContextTool,
  getArchitecture,
  updateContextTool,
  planSetup,
  detectDns,
  checkConnections,
  getRepositoryTool,
  createRepositoryTool,
  getInfrastructureTool,
  createHostingTool,
  getDeploymentStatusTool,
  deployTool,
  getBuildLogsTool,
  getDatabaseTool,
  createDatabaseTool,
  getSchemaTool,
  checkDbSecurityTool,
  planMigrationTool,
  getApprovalTool,
  executeSetupTool,
  getSetupStatusTool,
  resumeSetupTool,
  verifyInfrastructureTool,
  checkDomainAvailabilityTool,
  connectDomainTool,
  checkDnsTool,
  configureEmailTool,
  verifyEmailDomainTool,
  sendTestEmailTool,
  healthCheckTool,
  diagnoseTool,
  planRepairTool,
  executeRepairTool,
  getRuntimeErrorsTool,
  getDatabaseHealthTool,
  rollbackTool,
  planNameserverTool,
  prepareDnsMoveTool,
  replaceDnsRecordsTool,
  configureRedirectsTool,
  securityAuditTool,
  createBackupTool,
  listBackupsTool,
  planRestoreTool,
  restoreDatabaseTool,
  getCostsTool,
  getBillingTool,
  getPaymentsStatusTool,
];

/** Tools Claude sees: implemented AND live at the current stage per the catalogue. */
export function liveTools(): Tool[] {
  const live = new Set(MAGIC_TOOLS.filter((t) => t.stage <= MAGIC_MCP_LIVE_STAGE).map((t) => t.name));
  return IMPLEMENTED.filter((t) => live.has(t.name));
}

export const IMPLEMENTED_TOOL_NAMES = IMPLEMENTED.map((t) => t.name);

/** Model-facing message for domain errors. */
export function explainError(e: unknown): string | null {
  if (e instanceof MagicError && e.code !== "internal") return e.message;
  if (e instanceof MagicError) return `${e.message} Nothing else was changed.`;
  return null;
}

export type { ToolOutput };
