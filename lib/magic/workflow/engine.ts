// The Magic setup workflow engine (Stage 6).
//
// A workflow is a fixed list of steps (definition.ts) stored in
// magic_workflow_steps. Work happens in magic_jobs: one queued-or-running job
// per workflow (DB-enforced), claimed with FOR UPDATE SKIP LOCKED by
// public.magic_claim_jobs. A Supabase pg_cron job calls /api/magic/cron/tick
// every minute; the web app and Claude also "kick" the queue right after
// starting or resuming, so nobody waits a minute for the first step.
//
// No long-running requests: each job runs one step with a timeout, records
// the result, and queues whatever comes next. Waiting (for an account to be
// connected, an approval, or Vercel/Supabase to finish) is a queued job that
// looks again later. Steps call idempotent services, so retries and resumes
// never duplicate anything.
//
// The engine acts as "system" on behalf of the person who started (or last
// resumed) the workflow, and only while they still have edit rights. It can
// ask for approvals but can never approve them.

import "server-only";
import { randomBytes } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { getMagicPlan } from "../config/plans";
import { MagicError, getProject, type Actor, type ProjectRow } from "../server/projects";
import { ProviderError } from "../providers/types";
import { audit } from "../server/audit";
import { safeErrorMessage } from "../redact";
import { STEP_DEFINITIONS, WORKFLOW_STATUS_COPY, backoffMs, stepsForPlan, type StepKey, type WorkflowStatus } from "./definition";
import { DNS_TIMEOUT_COPY, WAIT_TIMEOUT_COPY, classifyFailure, finalStatus, isFinished, maxWaitMs, recheckDelayMs, workflowStatusFor, type StepOutcome, type StepStatus } from "./logic";
import { STEP_RUNNERS, type StepRunner } from "./steps";

export const SETUP_KIND = "initial_setup";
const FINISHED: WorkflowStatus[] = ["completed", "partially_complete", "cancelled", "failed"];

type WorkflowRow = {
  id: string;
  account_id: string;
  project_id: string;
  kind: string;
  status: WorkflowStatus;
  current_step: string | null;
  plan: { origin?: string; steps?: string[] } & Record<string, unknown>;
  last_error: string | null;
  created_by: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
};

type StepRow = {
  id: string;
  workflow_id: string;
  account_id: string;
  step_key: StepKey;
  position: number;
  status: StepStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  output: Record<string, unknown>;
  started_at: string | null;
  completed_at: string | null;
  waiting_since: string | null;
  approval_id: string | null;
};

type JobRow = { id: string; account_id: string; workflow_id: string | null; step_id: string | null; attempts: number; max_attempts: number };

const WF_COLUMNS = "id, account_id, project_id, kind, status, current_step, plan, last_error, created_by, started_at, completed_at, created_at";
const STEP_COLUMNS = "id, workflow_id, account_id, step_key, position, status, attempts, max_attempts, next_attempt_at, last_error, output, started_at, completed_at, waiting_since, approval_id";

export type SetupStepView = {
  key: StepKey;
  title: string;
  plain: string;
  status: StepStatus;
  note: string | null;
  lastError: string | null;
  attempts: number;
  actionUrl: string | null;
  completedAt: string | null;
};

export type SetupView = {
  id: string;
  projectId: string;
  status: WorkflowStatus;
  statusLabel: string;
  currentStep: StepKey | null;
  lastError: string | null;
  startedAt: string | null;
  completedAt: string | null;
  steps: SetupStepView[];
};

const nowIso = () => new Date().toISOString();
const defOf = (key: StepKey) => STEP_DEFINITIONS.find((d) => d.key === key)!;

function view(wf: WorkflowRow, steps: StepRow[]): SetupView {
  return {
    id: wf.id,
    projectId: wf.project_id,
    status: wf.status,
    statusLabel: WORKFLOW_STATUS_COPY[wf.status],
    currentStep: (wf.current_step as StepKey) ?? null,
    lastError: wf.last_error,
    startedAt: wf.started_at,
    completedAt: wf.completed_at,
    steps: steps
      .sort((a, b) => a.position - b.position)
      .map((s) => {
        const d = defOf(s.step_key);
        const out = s.output ?? {};
        return {
          key: s.step_key,
          title: d?.title ?? s.step_key,
          plain: d?.plain ?? s.step_key,
          status: s.status,
          note: typeof out.note === "string" ? out.note : null,
          lastError: s.last_error,
          attempts: s.attempts,
          actionUrl: typeof out.approval_url === "string" ? out.approval_url : typeof out.connect_url === "string" ? out.connect_url : null,
          completedAt: s.completed_at,
        };
      }),
  };
}

async function loadSteps(workflowId: string, accountId: string): Promise<StepRow[]> {
  const { data } = await createAdminClient().from("magic_workflow_steps").select(STEP_COLUMNS).eq("workflow_id", workflowId).eq("account_id", accountId).order("position");
  return (data ?? []) as StepRow[];
}

async function loadWorkflow(id: string, accountId: string): Promise<WorkflowRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { data } = await createAdminClient().from("magic_workflows").select(WF_COLUMNS).eq("id", id).eq("account_id", accountId).maybeSingle();
  return (data as WorkflowRow | null) ?? null;
}

async function liveWorkflow(accountId: string, projectId: string): Promise<WorkflowRow | null> {
  const { data } = await createAdminClient()
    .from("magic_workflows")
    .select(WF_COLUMNS)
    .eq("account_id", accountId)
    .eq("project_id", projectId)
    .eq("kind", SETUP_KIND)
    .not("status", "in", `(${FINISHED.join(",")})`)
    .limit(1)
    .maybeSingle();
  return (data as WorkflowRow | null) ?? null;
}

async function patchWorkflow(wf: Pick<WorkflowRow, "id" | "account_id">, patch: Partial<WorkflowRow>) {
  await createAdminClient().from("magic_workflows").update(patch).eq("id", wf.id).eq("account_id", wf.account_id);
}

async function patchStep(s: Pick<StepRow, "id" | "account_id">, patch: Partial<StepRow>) {
  await createAdminClient().from("magic_workflow_steps").update(patch).eq("id", s.id).eq("account_id", s.account_id);
}

async function setProjectStatus(accountId: string, projectId: string, status: ProjectRow["status"]) {
  await createAdminClient().from("magic_projects").update({ status }).eq("id", projectId).eq("account_id", accountId).neq("status", "archived");
}

/** Queue a step. A workflow can only have one queued/running job; if one is queued already, bring it forward instead. */
async function enqueue(wf: Pick<WorkflowRow, "id" | "account_id">, stepId: string, runAfter: Date = new Date()): Promise<void> {
  const admin = createAdminClient();
  const { error } = await admin.from("magic_jobs").insert({
    account_id: wf.account_id,
    workflow_id: wf.id,
    step_id: stepId,
    kind: "workflow.step",
    run_after: runAfter.toISOString(),
    idempotency_key: `${stepId}:${randomBytes(9).toString("base64url")}`,
  });
  if (error) {
    // Unique (one live job per workflow): point the existing queued job at this step and time.
    await admin.from("magic_jobs").update({ step_id: stepId, run_after: runAfter.toISOString() }).eq("workflow_id", wf.id).eq("account_id", wf.account_id).eq("status", "queued");
  }
}

// ── Starting, resuming, cancelling ──────────────────────────────────────────

function assertCanRun(actor: Actor) {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
}

/** Start the setup for a website (or return the one already running). */
export async function startSetup(actor: Actor, projectId: string, opts: { origin: string }): Promise<{ setup: SetupView; started: boolean }> {
  assertCanRun(actor);
  const project = await getProject(actor, projectId);
  if (project.status === "archived") throw new MagicError("validation", "This website is archived.");
  if (!project.setup_plan) throw new MagicError("validation", "Answer the setup questions first, so Magic knows what to build.");
  const existing = await liveWorkflow(actor.accountId, projectId);
  if (existing) return { setup: view(existing, await loadSteps(existing.id, actor.accountId)), started: false };

  const defs = stepsForPlan(project.setup_plan);
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("magic_workflows")
    .insert({
      account_id: actor.accountId,
      project_id: projectId,
      kind: SETUP_KIND,
      status: "queued",
      idempotency_key: `${SETUP_KIND}:${projectId}:${Date.now()}`,
      current_step: defs[0].key,
      plan: { origin: opts.origin, steps: defs.map((d) => d.key), template: project.setup_plan.template },
      created_by: actor.userId,
      started_at: nowIso(),
    })
    .select(WF_COLUMNS)
    .single();
  if (error || !data) {
    const raced = await liveWorkflow(actor.accountId, projectId);
    if (raced) return { setup: view(raced, await loadSteps(raced.id, actor.accountId)), started: false };
    throw new MagicError("internal", "Couldn't start the setup.");
  }
  const wf = data as WorkflowRow;
  const { data: steps, error: stepErr } = await admin
    .from("magic_workflow_steps")
    .insert(defs.map((d, i) => ({ workflow_id: wf.id, account_id: actor.accountId, step_key: d.key, position: i, status: i === 0 ? "queued" : "pending", max_attempts: d.maxAttempts })))
    .select(STEP_COLUMNS);
  if (stepErr || !steps?.length) {
    await patchWorkflow(wf, { status: "failed", last_error: "Couldn't prepare the setup steps." });
    throw new MagicError("internal", "Couldn't start the setup.");
  }
  const first = (steps as StepRow[]).find((s) => s.position === 0)!;
  await enqueue(wf, first.id);
  await setProjectStatus(actor.accountId, projectId, "provisioning");
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "workflow.started",
    summary: `Started setting up ${project.name} (${defs.length} steps)`,
    details: { workflow_id: wf.id },
  });
  return { setup: view(wf, steps as StepRow[]), started: true };
}

/** Continue a paused or failed setup: retry the step that stopped, or look again now if it's waiting. */
export async function resumeSetup(actor: Actor, workflowId: string): Promise<SetupView> {
  assertCanRun(actor);
  const wf = await loadWorkflow(workflowId, actor.accountId);
  if (!wf) throw new MagicError("not_found", "That setup doesn't exist.");
  await getProject(actor, wf.project_id);
  if (wf.status === "completed" || wf.status === "partially_complete" || wf.status === "cancelled") {
    throw new MagicError("validation", "This setup has finished. Start a new one if you need to.");
  }
  const steps = await loadSteps(wf.id, actor.accountId);
  const stuck = steps.find((s) => !isFinished(s.status) && s.status !== "pending" && s.status !== "cancelled") ?? steps.find((s) => s.status === "pending");
  if (!stuck) throw new MagicError("validation", "Nothing to resume.");
  if (stuck.status === "running") return view(wf, steps);
  if (stuck.status === "failed") {
    // A fresh start for this step: new attempts, and a new approval request if it needs one.
    await patchStep(stuck, { status: "queued", attempts: 0, last_error: null, waiting_since: null, approval_id: null, output: {}, next_attempt_at: null });
  } else if (stuck.status === "pending") {
    await patchStep(stuck, { status: "queued" });
  }
  // Whoever resumes takes over as the person the engine acts for.
  await patchWorkflow(wf, { status: "queued", last_error: null, current_step: stuck.step_key, ...(actor.userId ? { created_by: actor.userId } : {}) });
  await enqueue(wf, stuck.id);
  await setProjectStatus(actor.accountId, wf.project_id, "provisioning");
  await audit({
    accountId: actor.accountId,
    projectId: wf.project_id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "workflow.resumed",
    summary: `Resumed setup at “${defOf(stuck.step_key)?.title ?? stuck.step_key}”`,
    details: { workflow_id: wf.id },
  });
  return view({ ...wf, status: "queued", last_error: null }, await loadSteps(wf.id, actor.accountId));
}

/** Stop a setup. Nothing already created is removed. */
export async function cancelSetup(actor: Actor, workflowId: string): Promise<SetupView> {
  assertCanRun(actor);
  const wf = await loadWorkflow(workflowId, actor.accountId);
  if (!wf) throw new MagicError("not_found", "That setup doesn't exist.");
  const project = await getProject(actor, wf.project_id);
  if (FINISHED.includes(wf.status) && wf.status !== "failed") return view(wf, await loadSteps(wf.id, actor.accountId));
  const admin = createAdminClient();
  await admin.from("magic_jobs").update({ status: "cancelled" }).eq("workflow_id", wf.id).eq("account_id", actor.accountId).eq("status", "queued");
  await admin
    .from("magic_workflow_steps")
    .update({ status: "cancelled" })
    .eq("workflow_id", wf.id)
    .eq("account_id", actor.accountId)
    .not("status", "in", "(completed,skipped,running)");
  await patchWorkflow(wf, { status: "cancelled", completed_at: nowIso() });
  await setProjectStatus(actor.accountId, wf.project_id, project.live_url ? "active" : "planned");
  await audit({
    accountId: actor.accountId,
    projectId: wf.project_id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "workflow.cancelled",
    summary: "Stopped the setup. Anything already created was kept.",
    details: { workflow_id: wf.id },
  });
  return view({ ...wf, status: "cancelled" }, await loadSteps(wf.id, actor.accountId));
}

/** The website's latest setup, or null if it has never been started. */
export async function getSetupStatus(actor: Actor, projectId: string): Promise<SetupView | null> {
  await getProject(actor, projectId);
  const { data } = await createAdminClient()
    .from("magic_workflows")
    .select(WF_COLUMNS)
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("kind", SETUP_KIND)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  return view(data as WorkflowRow, await loadSteps(data.id as string, actor.accountId));
}

// ── Running jobs ────────────────────────────────────────────────────────────

/** Act for the person who started/resumed the workflow, only while they can still edit. */
async function engineActor(wf: WorkflowRow): Promise<Actor | null> {
  if (!wf.created_by) return null;
  const admin = createAdminClient();
  const [{ data: m }, { data: account }, { data: sub }] = await Promise.all([
    admin.from("magic_memberships").select("role").eq("account_id", wf.account_id).eq("user_id", wf.created_by).maybeSingle<{ role: string }>(),
    admin.from("magic_accounts").select("plan_id").eq("id", wf.account_id).maybeSingle<{ plan_id: string }>(),
    admin.from("magic_subscriptions").select("plan_id, status").eq("account_id", wf.account_id).maybeSingle<{ plan_id: string; status: string }>(),
  ]);
  if (!m || !account || (m.role !== "owner" && m.role !== "admin")) return null;
  const planId = sub && (sub.status === "active" || sub.status === "trialing") ? sub.plan_id : account.plan_id;
  return { accountId: wf.account_id, userId: wf.created_by, supabase: admin, plan: getMagicPlan(planId), canWrite: true, via: "system" };
}

function errorMessage(e: unknown): string {
  if (e instanceof MagicError) return e.message;
  if (e instanceof ProviderError) return e.message;
  return "Something unexpected went wrong.";
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        t = setTimeout(() => reject(new MagicError("internal", "This step took too long; trying again.")), ms);
      }),
    ]);
  } finally {
    if (t) clearTimeout(t);
  }
}

async function finishJob(jobId: string, status: "succeeded" | "failed" | "cancelled", lastError?: string) {
  await createAdminClient().from("magic_jobs").update({ status, last_error: lastError ?? null, locked_at: null }).eq("id", jobId);
}

async function failWorkflow(wf: WorkflowRow, step: StepRow | null, message: string) {
  if (step) await patchStep(step, { status: "failed", last_error: message, completed_at: null });
  await patchWorkflow(wf, { status: "failed", last_error: message, ...(step ? { current_step: step.step_key } : {}) });
  await setProjectStatus(wf.account_id, wf.project_id, "attention");
  await audit({
    accountId: wf.account_id,
    projectId: wf.project_id,
    actorType: "system",
    action: "workflow.failed",
    outcome: "failure",
    summary: `Setup stopped${step ? ` at “${defOf(step.step_key)?.title ?? step.step_key}”` : ""}: ${message}`.slice(0, 300),
    details: { workflow_id: wf.id },
  });
}

export type RunOptions = { budgetMs?: number; workflowId?: string; worker?: string; runners?: Partial<Record<StepKey, StepRunner>> };

/** Claim and run due jobs until the time budget runs out. Returns how many ran. */
export async function runDueJobs(opts: RunOptions = {}): Promise<{ ran: number }> {
  const budget = opts.budgetMs ?? 45_000;
  const deadline = Date.now() + budget;
  const worker = opts.worker ?? `w-${randomBytes(4).toString("hex")}`;
  const admin = createAdminClient();
  let ran = 0;
  while (Date.now() < deadline - 2_000 && ran < 50) {
    const { data, error } = await admin.rpc("magic_claim_jobs", { p_worker: worker, p_limit: 1, p_workflow: opts.workflowId ?? null });
    if (error) {
      console.error("magic claim failed:", error.message);
      break;
    }
    const job = (Array.isArray(data) ? data[0] : null) as JobRow | null;
    if (!job) break;
    ran++;
    try {
      await runJob(job, opts.runners);
    } catch (e) {
      console.error("magic job crashed:", safeErrorMessage(e));
      await recoverCrashedJob(job);
    }
  }
  return { ran };
}

/**
 * runJob threw (database blip, bug). Put the same job back in the queue with a
 * delay so the setup doesn't stall; after max_attempts, stop the setup with a
 * clear message instead of looping forever.
 */
async function recoverCrashedJob(job: JobRow): Promise<void> {
  const admin = createAdminClient();
  try {
    if (job.attempts < job.max_attempts) {
      const wait = Math.max(backoffMs(job.attempts), 30_000);
      await admin
        .from("magic_jobs")
        .update({ status: "queued", locked_at: null, locked_by: null, run_after: new Date(Date.now() + wait).toISOString(), last_error: "Crashed; will be retried." })
        .eq("id", job.id)
        .eq("status", "running");
      return;
    }
    await finishJob(job.id, "failed", "Crashed repeatedly.");
    if (!job.workflow_id) return;
    const wf = await loadWorkflow(job.workflow_id, job.account_id);
    if (!wf || isFinishedWorkflow(wf.status)) return;
    const { data: stepData } = job.step_id
      ? await admin.from("magic_workflow_steps").select(STEP_COLUMNS).eq("id", job.step_id).eq("account_id", job.account_id).maybeSingle()
      : { data: null };
    await failWorkflow(wf, (stepData as StepRow | null) ?? null, "Something unexpected kept going wrong on our side. Press Resume to try again.");
  } catch (e) {
    console.error("magic job recovery failed:", safeErrorMessage(e));
  }
}

function isFinishedWorkflow(status: WorkflowStatus): boolean {
  return status === "failed" || status === "completed" || status === "cancelled" || status === "partially_complete";
}

async function runJob(job: JobRow, overrides?: Partial<Record<StepKey, StepRunner>>): Promise<void> {
  const admin = createAdminClient();
  if (!job.workflow_id || !job.step_id) return finishJob(job.id, "cancelled");
  const wf = await loadWorkflow(job.workflow_id, job.account_id);
  const { data: stepData } = await admin.from("magic_workflow_steps").select(STEP_COLUMNS).eq("id", job.step_id).eq("account_id", job.account_id).maybeSingle();
  const step = stepData as StepRow | null;
  if (!wf || !step || wf.status === "cancelled" || wf.status === "completed" || wf.status === "partially_complete" || isFinished(step.status) || step.status === "cancelled") {
    return finishJob(job.id, "cancelled");
  }

  const actor = await engineActor(wf);
  if (!actor) {
    await finishJob(job.id, "failed", "No one with edit rights");
    return failWorkflow(wf, step, "The person who started this setup can no longer make changes in this workspace. An owner or admin can press Resume to continue it.");
  }
  let project: ProjectRow;
  try {
    project = await getProject(actor, wf.project_id);
  } catch {
    return finishJob(job.id, "cancelled");
  }
  if (project.status === "archived" || !project.setup_plan) return finishJob(job.id, "cancelled");

  const def = defOf(step.step_key);
  const runner = overrides?.[step.step_key] ?? STEP_RUNNERS[step.step_key];
  const now = nowIso();
  await patchStep(step, { status: "running", started_at: step.started_at ?? now });
  await patchWorkflow(wf, { status: "running", current_step: step.step_key });

  const all = await loadSteps(wf.id, wf.account_id);
  const finishedAt = Object.fromEntries(all.filter((s) => s.completed_at).map((s) => [s.step_key, s.completed_at!])) as Partial<Record<StepKey, string>>;

  let outcome: StepOutcome;
  try {
    outcome = await withTimeout(
      runner({
        actor,
        project,
        plan: project.setup_plan,
        origin: typeof wf.plan?.origin === "string" ? wf.plan.origin : "",
        step: { id: step.id, key: step.step_key, output: step.output ?? {}, approval_id: step.approval_id, started_at: step.started_at },
        finishedAt,
      }),
      def.timeoutMs
    );
  } catch (e) {
    const message = errorMessage(e);
    if (!(e instanceof MagicError) && !(e instanceof ProviderError)) console.error(`magic step ${step.step_key} failed:`, safeErrorMessage(e));
    const attempts = step.attempts + 1;
    const retry = classifyFailure(e as { code?: string; kind?: string }) === "retry" && attempts < step.max_attempts;
    await finishJob(job.id, "failed", message);
    if (retry) {
      const wait = Math.max(backoffMs(attempts), 2_000);
      await patchStep(step, { status: "retrying", attempts, last_error: message, next_attempt_at: new Date(Date.now() + wait).toISOString() });
      await patchWorkflow(wf, { status: "retrying", last_error: message });
      await enqueue(wf, step.id, new Date(Date.now() + wait));
      return;
    }
    await patchStep(step, { attempts });
    return failWorkflow(wf, step, message);
  }

  // Cancelled (or resumed elsewhere) while this step was running: record nothing more.
  const latest = await loadWorkflow(wf.id, wf.account_id);
  if (!latest || latest.status === "cancelled") return finishJob(job.id, "cancelled");

  if (outcome.kind === "waiting") {
    const since = step.waiting_since ?? now;
    const waited = Date.now() - new Date(since).getTime();
    await finishJob(job.id, "succeeded");
    if (waited > maxWaitMs(outcome.wait, outcome.pace)) return failWorkflow(wf, step, outcome.pace === "dns" ? DNS_TIMEOUT_COPY : WAIT_TIMEOUT_COPY[outcome.wait]);
    const approvalId = typeof outcome.output?.approval_id === "string" ? (outcome.output.approval_id as string) : step.approval_id;
    await patchStep(step, { status: outcome.wait, waiting_since: since, approval_id: approvalId, last_error: null, output: { ...(outcome.output ?? {}), note: outcome.note } });
    await patchWorkflow(wf, { status: workflowStatusFor(outcome.wait) as WorkflowStatus, last_error: null });
    await enqueue(wf, step.id, new Date(Date.now() + recheckDelayMs(outcome.wait, waited, outcome.pace)));
    return;
  }

  await patchStep(step, {
    status: outcome.kind === "completed" ? "completed" : "skipped",
    completed_at: nowIso(),
    last_error: null,
    waiting_since: null,
    output: { ...(outcome.output ?? {}), note: outcome.note ?? null, ...(outcome.kind === "skipped" && outcome.notAvailableYet ? { notAvailableYet: true } : {}) },
  });
  await finishJob(job.id, "succeeded");

  const fresh = await loadSteps(wf.id, wf.account_id);
  const next = fresh.find((s) => s.status === "pending" || s.status === "queued");
  if (next) {
    await patchStep(next, { status: "queued" });
    await patchWorkflow(wf, { status: "queued", current_step: next.step_key });
    await enqueue(wf, next.id);
    return;
  }
  const status = finalStatus(fresh);
  await patchWorkflow(wf, { status, current_step: null, completed_at: nowIso(), last_error: null });
  await setProjectStatus(wf.account_id, wf.project_id, "active");
  await audit({
    accountId: wf.account_id,
    projectId: wf.project_id,
    actorType: "system",
    action: "workflow.completed",
    summary: status === "completed" ? `Setup finished: ${project.name} is live` : `Setup finished the parts available today: ${project.name} is live (domain/email come in a later stage)`,
    details: { workflow_id: wf.id, status },
  });
}

/**
 * Something the setup may be waiting for just happened (an approval, a new
 * connection): bring the website's queued job forward. Returns the workflow
 * id to run, if any.
 */
export async function nudgeSetup(accountId: string, projectId?: string | null): Promise<string | null> {
  const admin = createAdminClient();
  let q = admin.from("magic_workflows").select("id").eq("account_id", accountId).eq("kind", SETUP_KIND).not("status", "in", `(${FINISHED.join(",")})`);
  if (projectId) q = q.eq("project_id", projectId);
  const { data } = await q.order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!data) return null;
  await admin.from("magic_jobs").update({ run_after: nowIso() }).eq("workflow_id", data.id).eq("account_id", accountId).eq("status", "queued");
  return data.id as string;
}
