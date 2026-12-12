// Project + onboarding service. The single implementation behind both the
// website (server actions) and, from Stage 2, the MCP tools. That is what
// makes onboarding state shared: there is one code path and one database row.
//
// The website passes the caller's RLS-scoped session client. The MCP server
// passes the service-role client (an OAuth token is not a Supabase session),
// which is why EVERY query here also filters by actor.accountId: a forged
// project id from another account is simply not found, with or without RLS.

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  requirementsSchema,
  inferSetupPlan,
  nextUnansweredStep,
  slugify,
  type Requirements,
  type SetupPlan,
  type OnboardingStepId,
} from "../requirements";
import type { MagicPlan } from "../config/plans";
import { audit } from "./audit";

export type Actor = {
  accountId: string;
  userId: string;
  supabase: SupabaseClient;
  plan: MagicPlan;
  canWrite: boolean;
  via: "user" | "claude" | "system";
};

export type ProjectRow = {
  id: string;
  account_id: string;
  name: string;
  slug: string;
  description: string | null;
  site_type: string | null;
  status: "onboarding" | "planned" | "provisioning" | "active" | "attention" | "paused" | "archived";
  onboarding_step: OnboardingStepId;
  requirements: Requirements;
  setup_plan: SetupPlan | null;
  domain_workflow: "vercel_url" | "external_dns" | "vercel_dns" | null;
  live_url: string | null;
  primary_domain: string | null;
  created_at: string;
  updated_at: string;
};

const PROJECT_COLUMNS =
  "id, account_id, name, slug, description, site_type, status, onboarding_step, requirements, setup_plan, domain_workflow, live_url, primary_domain, created_at, updated_at";

export class MagicError extends Error {
  constructor(
    public readonly code: "not_found" | "forbidden" | "limit_reached" | "validation" | "internal",
    message: string
  ) {
    super(message);
  }
}

function assertWriter(actor: Actor) {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
}

export async function listProjects(actor: Actor, opts: { includeArchived?: boolean } = {}): Promise<ProjectRow[]> {
  let q = actor.supabase
    .from("magic_projects")
    .select(PROJECT_COLUMNS)
    .eq("account_id", actor.accountId)
    .order("updated_at", { ascending: false });
  if (!opts.includeArchived) q = q.neq("status", "archived");
  const { data, error } = await q;
  if (error) throw new MagicError("internal", "Couldn't load your websites.");
  return (data ?? []) as ProjectRow[];
}

export async function getProject(actor: Actor, id: string): Promise<ProjectRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new MagicError("not_found", "Website not found.");
  const { data, error } = await actor.supabase
    .from("magic_projects")
    .select(PROJECT_COLUMNS)
    .eq("id", id)
    .eq("account_id", actor.accountId)
    .maybeSingle();
  if (error) throw new MagicError("internal", "Couldn't load that website.");
  if (!data) throw new MagicError("not_found", "Website not found.");
  return data as ProjectRow;
}

async function uniqueSlug(actor: Actor, base: string, excludeId?: string): Promise<string> {
  const { data } = await actor.supabase
    .from("magic_projects")
    .select("id, slug")
    .eq("account_id", actor.accountId)
    .like("slug", `${base}%`);
  const taken = new Set((data ?? []).filter((r) => r.id !== excludeId).map((r) => r.slug as string));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const s = `${base.slice(0, 58)}-${i}`;
    if (!taken.has(s)) return s;
  }
  return `${base.slice(0, 50)}-${Date.now().toString(36)}`;
}

/**
 * Start onboarding, or resume the newest unfinished one: calling it twice
 * (refresh, second Claude chat) never creates a duplicate draft.
 */
export async function startOnboarding(
  actor: Actor,
  opts: { forceNew?: boolean } = {}
): Promise<{ project: ProjectRow; resumed: boolean }> {
  assertWriter(actor);
  const projects = await listProjects(actor);
  const draft = projects.find((p) => p.status === "onboarding");
  if (draft && !opts.forceNew) return { project: draft, resumed: true };

  if (projects.length >= actor.plan.maxProjects) {
    if (draft) return { project: draft, resumed: true };
    throw new MagicError(
      "limit_reached",
      `Your ${actor.plan.name} plan includes ${actor.plan.maxProjects} website${actor.plan.maxProjects === 1 ? "" : "s"}. Archive one or change plan to add another.`
    );
  }

  const slug = await uniqueSlug(actor, "new-website");
  const { data, error } = await actor.supabase
    .from("magic_projects")
    .insert({
      account_id: actor.accountId,
      name: "New website",
      slug,
      status: "onboarding",
      onboarding_step: "site_type",
      requirements: {},
      created_by: actor.userId,
    })
    .select(PROJECT_COLUMNS)
    .single();
  if (error || !data) throw new MagicError("internal", "Couldn't start a new website.");

  await audit({
    accountId: actor.accountId,
    projectId: data.id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "project.onboarding_started",
    summary: "Started setting up a new website",
  });
  return { project: data as ProjectRow, resumed: false };
}

/**
 * Merge answers into a project's requirements. Unknown keys are rejected by
 * the schema; the next step is derived, not trusted from the caller.
 * When every question is answered, the plan is computed deterministically.
 */
export async function updateRequirements(
  actor: Actor,
  projectId: string,
  patch: Partial<Record<keyof Requirements, unknown>>,
  opts: { goTo?: OnboardingStepId } = {}
): Promise<ProjectRow> {
  assertWriter(actor);
  const project = await getProject(actor, projectId);
  if (project.status !== "onboarding" && project.status !== "planned") {
    throw new MagicError("validation", "This website's setup has already started, so its answers are locked.");
  }

  const parsedPatch = requirementsSchema.strict().partial().safeParse(patch);
  if (!parsedPatch.success) {
    const first = parsedPatch.error.issues[0];
    throw new MagicError("validation", first?.message ?? "Some answers weren't valid.");
  }

  const merged: Requirements = { ...project.requirements, ...stripUndefined(parsedPatch.data) };
  if (merged.hasDomain && merged.hasDomain !== "yes") delete merged.domain;

  const step = opts.goTo ?? nextUnansweredStep(merged);
  const complete = nextUnansweredStep(merged) === "review";
  const plan = complete ? inferSetupPlan(merged) : null;

  const update: Record<string, unknown> = {
    requirements: merged,
    onboarding_step: step,
    site_type: merged.siteType ?? null,
    description: merged.description ?? null,
    setup_plan: plan,
    domain_workflow: plan?.domainWorkflow ?? null,
    primary_domain: plan?.domain ?? null,
    status: complete ? "planned" : "onboarding",
  };
  if (merged.name && merged.name !== project.name) {
    update.name = merged.name;
    update.slug = await uniqueSlug(actor, slugify(merged.name), project.id);
  }

  const { data, error } = await actor.supabase
    .from("magic_projects")
    .update(update)
    .eq("id", project.id)
    .eq("account_id", actor.accountId)
    .select(PROJECT_COLUMNS)
    .single();
  if (error || !data) throw new MagicError("internal", "Couldn't save your answer.");

  if (plan) await seedProjectContext(actor, data as ProjectRow, plan);

  await audit({
    accountId: actor.accountId,
    projectId: project.id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: complete ? "project.plan_ready" : "project.requirements_updated",
    summary: complete ? `Setup plan ready for ${data.name}` : `Saved answers for ${data.name}`,
    details: { fields: Object.keys(parsedPatch.data) },
  });
  return data as ProjectRow;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

async function seedProjectContext(actor: Actor, project: ProjectRow, plan: SetupPlan) {
  const { error } = await actor.supabase.from("magic_project_context").upsert(
    {
      project_id: project.id,
      account_id: actor.accountId,
      summary: project.description ?? "",
      architecture: {
        template: plan.template,
        stack: ["Next.js", "TypeScript", "Tailwind CSS", ...(plan.features.database ? ["Supabase"] : []), "Vercel", "GitHub", ...(plan.features.email ? ["Resend"] : [])],
        features: plan.features,
        domainWorkflow: plan.domainWorkflow,
      },
      source: "onboarding",
    },
    { onConflict: "project_id" }
  );
  if (error) console.error("seed project context failed:", error.message);
}

export async function renameProject(actor: Actor, projectId: string, name: string): Promise<ProjectRow> {
  assertWriter(actor);
  const clean = name.trim();
  if (!clean || clean.length > 80) throw new MagicError("validation", "Name must be 1–80 characters.");
  const project = await getProject(actor, projectId);
  const { data, error } = await actor.supabase
    .from("magic_projects")
    .update({ name: clean, slug: await uniqueSlug(actor, slugify(clean), project.id) })
    .eq("id", project.id)
    .eq("account_id", actor.accountId)
    .select(PROJECT_COLUMNS)
    .single();
  if (error || !data) throw new MagicError("internal", "Couldn't rename the website.");
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "project.renamed",
    summary: `Renamed website to ${clean}`,
  });
  return data as ProjectRow;
}

/** Archive in Magic only. Never touches the customer's GitHub/Vercel/Supabase resources. */
export async function archiveProject(actor: Actor, projectId: string): Promise<void> {
  assertWriter(actor);
  const project = await getProject(actor, projectId);
  const { error } = await actor.supabase
    .from("magic_projects")
    .update({ status: "archived", archived_at: new Date().toISOString() })
    .eq("id", project.id)
    .eq("account_id", actor.accountId);
  if (error) throw new MagicError("internal", "Couldn't archive the website.");
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "project.archived",
    summary: `Archived ${project.name} in Magic (your accounts and website were not changed)`,
  });
}

export type ProjectContextRow = {
  summary: string;
  audience: string | null;
  architecture: Record<string, unknown>;
  decisions: unknown[];
  known_issues: unknown[];
  outstanding_tasks: unknown[];
  conventions: string | null;
  source: string;
  version: number;
  refreshed_at: string | null;
  updated_at: string;
};

export async function getProjectContext(actor: Actor, projectId: string): Promise<ProjectContextRow | null> {
  await getProject(actor, projectId);
  const { data } = await actor.supabase
    .from("magic_project_context")
    .select("summary, audience, architecture, decisions, known_issues, outstanding_tasks, conventions, source, version, refreshed_at, updated_at")
    .eq("project_id", projectId)
    .maybeSingle();
  return (data as ProjectContextRow | null) ?? null;
}

const contextItem = z.string().trim().min(1).max(500);
export const contextPatchSchema = z
  .object({
    summary: z.string().trim().max(2000).optional(),
    audience: z.string().trim().max(500).optional(),
    conventions: z.string().trim().max(4000).optional(),
    addDecisions: z
      .array(z.object({ decision: contextItem, reason: z.string().trim().max(500).optional() }).strict())
      .max(20)
      .optional(),
    addKnownIssues: z.array(contextItem).max(20).optional(),
    resolveKnownIssues: z.array(contextItem).max(20).optional(),
    addOutstandingTasks: z.array(contextItem).max(20).optional(),
    completeTasks: z.array(contextItem).max(20).optional(),
  })
  .strict();
export type ContextPatch = z.infer<typeof contextPatchSchema>;

const MAX_LIST = 100;
const textOf = (v: unknown) =>
  typeof v === "string" ? v : v && typeof v === "object" && "text" in v ? String((v as { text: unknown }).text) : "";

/**
 * Append decisions / issues / tasks and edit the summary fields. Lists are
 * capped (oldest dropped) so context stays small enough to load in one call.
 */
export async function updateProjectContext(actor: Actor, projectId: string, patch: ContextPatch): Promise<ProjectContextRow> {
  assertWriter(actor);
  const parsed = contextPatchSchema.safeParse(patch);
  if (!parsed.success) throw new MagicError("validation", parsed.error.issues[0]?.message ?? "Invalid context update.");
  const p = parsed.data;
  const project = await getProject(actor, projectId);
  const current = (await getProjectContext(actor, projectId)) ?? {
    summary: project.description ?? "",
    audience: null,
    architecture: {},
    decisions: [],
    known_issues: [],
    outstanding_tasks: [],
    conventions: null,
    source: "claude",
    version: 0,
    refreshed_at: null,
    updated_at: new Date().toISOString(),
  };
  const now = new Date().toISOString();
  const norm = (s: string) => s.trim().toLowerCase();

  const decisions = [
    ...(current.decisions as unknown[]),
    ...(p.addDecisions ?? []).map((d) => ({ text: d.decision, reason: d.reason ?? null, at: now })),
  ].slice(-MAX_LIST);

  const resolve = new Set((p.resolveKnownIssues ?? []).map(norm));
  const issues = [
    ...(current.known_issues as unknown[]).filter((i) => !resolve.has(norm(textOf(i)))),
    ...(p.addKnownIssues ?? []).map((text) => ({ text, at: now })),
  ].slice(-MAX_LIST);

  const done = new Set((p.completeTasks ?? []).map(norm));
  const tasks = [
    ...(current.outstanding_tasks as unknown[]).filter((t) => !done.has(norm(textOf(t)))),
    ...(p.addOutstandingTasks ?? []).map((text) => ({ text, at: now })),
  ].slice(-MAX_LIST);

  const row = {
    project_id: project.id,
    account_id: actor.accountId,
    summary: p.summary ?? current.summary,
    audience: p.audience ?? current.audience,
    conventions: p.conventions ?? current.conventions,
    architecture: current.architecture,
    decisions,
    known_issues: issues,
    outstanding_tasks: tasks,
    source: actor.via === "claude" ? "claude" : "user",
    version: current.version + 1,
  };
  const { data, error } = await actor.supabase
    .from("magic_project_context")
    .upsert(row, { onConflict: "project_id" })
    .select("summary, audience, architecture, decisions, known_issues, outstanding_tasks, conventions, source, version, refreshed_at, updated_at")
    .single();
  if (error || !data) throw new MagicError("internal", "Couldn't save the project notes.");

  await audit({
    accountId: actor.accountId,
    projectId: project.id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "project.context_updated",
    summary: `Updated notes for ${project.name}`,
    details: { fields: Object.keys(p) },
  });
  return data as ProjectContextRow;
}
