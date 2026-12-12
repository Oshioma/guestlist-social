"use server";

// Server actions for the Magic Setup web app. Each one re-derives the caller's
// account from the session (never from form input), validates its input, and
// delegates to the shared service in lib/magic/server, the same code the MCP
// tools use.

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimits } from "@/lib/auth/rate-limit";
import { getMagicContextForAction, MAGIC_MODE_COOKIE, type MagicContext } from "@/lib/magic/server/context";
import {
  startOnboarding,
  updateRequirements,
  renameProject,
  archiveProject,
  MagicError,
  type Actor,
  type ProjectRow,
} from "@/lib/magic/server/projects";
import { audit } from "@/lib/magic/server/audit";
import {
  createProjectRepository,
  detachRepository,
  disconnectGithub,
  linkRepository,
  type RepositoryInfo,
} from "@/lib/magic/server/github";
import {
  createHostingProject,
  deployLatest,
  detachHosting,
  disconnectVercel,
  getBuildLogs,
  type DeploymentInfo,
  type HostingInfo,
} from "@/lib/magic/server/vercel";
import {
  advanceDatabase,
  checkDatabaseSecurity,
  disconnectSupabase,
  getDatabaseSchema,
  requestDatabase,
  requestMigration,
  type DatabaseInfo,
  type SecurityFinding,
  type TableInfo,
} from "@/lib/magic/server/supabase";
import { rejectApproval } from "@/lib/magic/server/approvals";
import { listDnsConflicts, planNameserverMove, requestDnsZonePrep, requestRecordFix, requestRedirects, type NameserverMovePlan } from "@/lib/magic/server/dns";
import type { Conflict } from "@/lib/magic/dns-ops";
import { runSecurityAudit, type SecurityAudit } from "@/lib/magic/server/security";
import { createConfigSnapshot, planRestore, requestPitrRestore, type MagicBackupView, type RestorePlan } from "@/lib/magic/server/backups";
import {
  checkDomainAvailability,
  checkDomains,
  connectDomain,
  removeDomain,
  requestDomainPurchase,
  type Availability,
  type DomainsOverview,
} from "@/lib/magic/server/domains";
import { checkEmail, configureEmail, disconnectResend, removeEmail, sendTestEmail, type EmailView } from "@/lib/magic/server/email";
import { approveAndRun } from "@/lib/magic/server/approval-run";
import { cancelSetup, getSetupStatus, nudgeSetup, resumeSetup, runDueJobs, startSetup, type SetupView } from "@/lib/magic/workflow/engine";
import { detectDnsProvider, type DnsDetection } from "@/lib/magic/dns/detect";
import { safeErrorMessage } from "@/lib/magic/redact";
import type { OnboardingStepId } from "@/lib/magic/requirements";
import { revokeGrant } from "@/lib/magic/mcp/store";
import { originFromHeaders } from "@/lib/magic/mcp/http";
import { executeRepairs, runHealthCheck, type RepairOutcome } from "@/lib/magic/server/health";
import { requestProductionChange } from "@/lib/magic/server/vercel";
import { REPAIRS, type HealthReport, type RepairKind } from "@/lib/magic/maintenance";
import { approvalUrl } from "@/lib/magic/server/approvals";
import {
  authorizationServerMetadataUrl,
  issuerUrl,
  protectedResourceMetadataUrl,
  resourceUrl,
} from "@/lib/magic/mcp/oauth";

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

function actorFrom(ctx: MagicContext): Actor {
  return {
    accountId: ctx.accountId,
    userId: ctx.user.id,
    supabase: ctx.supabase,
    plan: ctx.plan,
    canWrite: ctx.canWrite,
    via: "user",
  };
}

async function withActor<T>(fn: (actor: Actor, ctx: MagicContext) => Promise<T>): Promise<Result<T>> {
  const ctx = await getMagicContextForAction();
  if (!ctx) return { ok: false, error: "Your session has ended. Please sign in again." };
  try {
    return { ok: true, data: await fn(actorFrom(ctx), ctx) };
  } catch (e) {
    if (e instanceof MagicError) return { ok: false, error: e.message };
    console.error("magic action failed:", safeErrorMessage(e));
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}

export type OnboardingSnapshot = Pick<
  ProjectRow,
  "id" | "name" | "status" | "onboarding_step" | "requirements" | "setup_plan" | "domain_workflow"
>;

const snapshot = (p: ProjectRow): OnboardingSnapshot => ({
  id: p.id,
  name: p.name,
  status: p.status,
  onboarding_step: p.onboarding_step,
  requirements: p.requirements,
  setup_plan: p.setup_plan,
  domain_workflow: p.domain_workflow,
});

const uuid = z.string().uuid();
const STEP_IDS = ["site_type", "name", "description", "domain", "accounts", "email", "payments", "review"] as const;

export async function saveOnboardingAnswer(
  projectId: string,
  patch: Record<string, unknown>,
  goTo?: OnboardingStepId
): Promise<Result<OnboardingSnapshot>> {
  if (!uuid.safeParse(projectId).success) return { ok: false, error: "Website not found." };
  if (goTo && !(STEP_IDS as readonly string[]).includes(goTo)) return { ok: false, error: "Unknown step." };
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { ok: false, error: "Invalid answer." };
  const res = await withActor((actor) => updateRequirements(actor, projectId, patch, { goTo }));
  if (res.ok) revalidatePath("/magic", "layout");
  return res.ok ? { ok: true, data: snapshot(res.data) } : res;
}

/**
 * First answer of a brand-new onboarding: creates (or resumes) the draft
 * website and saves the answer in one step, so visiting the page alone never
 * creates rows.
 */
export async function beginWebsite(patch: Record<string, unknown>): Promise<Result<OnboardingSnapshot>> {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { ok: false, error: "Invalid answer." };
  const res = await withActor(async (actor) => {
    const { project } = await startOnboarding(actor);
    return updateRequirements(actor, project.id, patch);
  });
  if (res.ok) revalidatePath("/magic", "layout");
  return res.ok ? { ok: true, data: snapshot(res.data) } : res;
}

export async function startNewWebsite(): Promise<void> {
  const res = await withActor((actor) => startOnboarding(actor, { forceNew: true }));
  if (!res.ok) redirect(`/magic/projects/new?error=${encodeURIComponent(res.error)}`);
  redirect(`/magic/onboarding?project=${res.data.project.id}`);
}

export async function setInterfaceMode(mode: "simple" | "advanced"): Promise<void> {
  (await cookies()).set(MAGIC_MODE_COOKIE, mode === "advanced" ? "advanced" : "simple", {
    path: "/magic",
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    httpOnly: true,
    maxAge: 60 * 60 * 24 * 365,
  });
  revalidatePath("/magic", "layout");
}

export async function renameWebsite(projectId: string, name: string): Promise<Result<{ name: string }>> {
  if (!uuid.safeParse(projectId).success) return { ok: false, error: "Website not found." };
  const res = await withActor((actor) => renameProject(actor, projectId, String(name ?? "")));
  if (res.ok) revalidatePath(`/magic/projects/${projectId}`);
  return res.ok ? { ok: true, data: { name: res.data.name } } : res;
}

export async function archiveWebsite(formData: FormData): Promise<void> {
  const projectId = String(formData.get("projectId") ?? "");
  if (!uuid.safeParse(projectId).success) redirect("/magic/projects");
  await withActor((actor) => archiveProject(actor, projectId));
  revalidatePath("/magic", "layout");
  redirect("/magic/projects");
}

export async function renameWorkspace(name: string): Promise<Result<{ name: string }>> {
  const clean = String(name ?? "").trim();
  if (!clean || clean.length > 120) return { ok: false, error: "Name must be 1–120 characters." };
  return withActor(async (actor, ctx) => {
    if (!ctx.canWrite) throw new MagicError("forbidden", "Only an owner or admin can rename the workspace.");
    const { error } = await ctx.supabase.from("magic_accounts").update({ name: clean }).eq("id", ctx.accountId);
    if (error) throw new MagicError("internal", "Couldn't rename the workspace.");
    await audit({
      accountId: ctx.accountId,
      actorType: "user",
      actorUserId: actor.userId,
      action: "account.renamed",
      summary: `Renamed workspace to ${clean}`,
    });
    revalidatePath("/magic", "layout");
    return { name: clean };
  });
}

/**
 * Delete the Magic workspace and everything Magic stores about it, including
 * encrypted credentials. Customer infrastructure (repositories, hosting,
 * databases, domains) is NOT touched, so the websites keep running.
 */
export async function deleteWorkspace(
  _prev: { error?: string } | null,
  formData: FormData
): Promise<{ error?: string }> {
  const ctx = await getMagicContextForAction();
  if (!ctx) return { error: "Your session has ended. Please sign in again." };
  if (ctx.role !== "owner") return { error: "Only the workspace owner can delete it." };
  if (String(formData.get("confirm") ?? "").trim() !== "DELETE") {
    return { error: "Type DELETE to confirm." };
  }
  // Provider token revocation joins this flow in Stage 3+ (adapter.revoke()).
  const admin = createAdminClient();
  const { error } = await admin.from("magic_accounts").delete().eq("id", ctx.accountId);
  if (error) return { error: "Couldn't delete the workspace. Please try again." };
  await ctx.supabase.auth.signOut();
  redirect("/magic?deleted=1");
}

export async function detectDomain(domain: string): Promise<Result<DnsDetection>> {
  const ctx = await getMagicContextForAction();
  if (!ctx) return { ok: false, error: "Your session has ended. Please sign in again." };
  const allowed = await checkRateLimits([{ key: `magic-dns:${ctx.user.id}`, limit: 20, windowSeconds: 600 }]);
  if (!allowed) return { ok: false, error: "Too many lookups. Please wait a few minutes." };
  try {
    return { ok: true, data: await detectDnsProvider(String(domain ?? "")) };
  } catch (e) {
    return { ok: false, error: safeErrorMessage(e, "We couldn't check that domain right now.") };
  }
}

// ── Claude connector (Stage 2) ──────────────────────────────────────────────

/** Settings → Connected apps → Disconnect. Only the user's own grants. */
export async function disconnectApp(formData: FormData): Promise<void> {
  const ctx = await getMagicContextForAction();
  if (!ctx) redirect("/magic/sign-in?next=/magic/settings");
  const grantId = String(formData.get("grantId") ?? "");
  const name = String(formData.get("clientName") ?? "an app").slice(0, 80);
  if (await revokeGrant(grantId, ctx.user.id, ctx.accountId)) {
    await audit({
      accountId: ctx.accountId,
      actorType: "user",
      actorUserId: ctx.user.id,
      action: "mcp.disconnected",
      summary: `Disconnected ${name} from Magic Setup`,
    });
  }
  revalidatePath("/magic/settings");
  revalidatePath("/magic/claude");
}

export type ConnectionCheck = { label: string; ok: boolean; detail: string };

/**
 * "Test connection" on the Claude page. Fetches Magic's own public discovery
 * documents and MCP endpoint exactly as Claude would (no token), and reports
 * whether Claude has connected and used it.
 */
export async function testClaudeConnection(): Promise<Result<ConnectionCheck[]>> {
  const ctx = await getMagicContextForAction();
  if (!ctx) return { ok: false, error: "Please sign in again." };
  if (!(await checkRateLimits([{ key: `magic-mcp-test:${ctx.user.id}`, limit: 10, windowSeconds: 60 }]))) {
    return { ok: false, error: "Please wait a minute before testing again." };
  }
  const origin = originFromHeaders(await headers());
  const checks: ConnectionCheck[] = [];
  const get = async (url: string, init?: RequestInit) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal, redirect: "manual", cache: "no-store" });
    } finally {
      clearTimeout(t);
    }
  };

  try {
    const r = await get(protectedResourceMetadataUrl(origin));
    const body = r.ok ? ((await r.json()) as { resource?: string }) : null;
    checks.push({
      label: "Connector address",
      ok: !!body && body.resource === resourceUrl(origin),
      detail: body ? `Claude will connect to ${body.resource}` : `Discovery returned HTTP ${r.status}`,
    });
  } catch {
    checks.push({ label: "Connector address", ok: false, detail: "Couldn't reach the discovery document." });
  }

  try {
    const r = await get(authorizationServerMetadataUrl(origin));
    const body = r.ok ? ((await r.json()) as { issuer?: string; code_challenge_methods_supported?: string[]; registration_endpoint?: string }) : null;
    const good = !!body && body.issuer === issuerUrl(origin) && !!body.registration_endpoint && !!body.code_challenge_methods_supported?.includes("S256");
    checks.push({ label: "Secure sign-in", ok: good, detail: good ? "OAuth sign-in with PKCE is ready" : `Sign-in metadata ${body ? "is incomplete" : `returned HTTP ${r.status}`}` });
  } catch {
    checks.push({ label: "Secure sign-in", ok: false, detail: "Couldn't reach the sign-in metadata." });
  }

  try {
    const r = await get(resourceUrl(origin), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const challenge = r.headers.get("www-authenticate") ?? "";
    const good = r.status === 401 && challenge.includes("resource_metadata=");
    checks.push({ label: "Magic endpoint", ok: good, detail: good ? "Online, and asks Claude to sign in" : `Unexpected response (HTTP ${r.status})` });
  } catch {
    checks.push({ label: "Magic endpoint", ok: false, detail: "Couldn't reach the endpoint." });
  }

  const { data: grants } = await ctx.supabase
    .from("magic_mcp_grants")
    .select("client_name, last_used_at")
    .eq("account_id", ctx.accountId)
    .is("revoked_at", null)
    .order("last_used_at", { ascending: false, nullsFirst: false })
    .limit(1);
  const g = grants?.[0];
  checks.push({
    label: "Claude connected",
    ok: !!g,
    detail: g
      ? g.last_used_at
        ? `Last used ${new Date(g.last_used_at as string).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC`
        : "Approved. Start a chat in Claude and say “Run Magic”."
      : "Not yet. Add the connector in Claude, then approve it.",
  });
  return { ok: true, data: checks };
}

// ── GitHub (Stage 3) ────────────────────────────────────────────────────────

/** Disconnect Magic from GitHub. Revokes Magic's token; repositories are untouched. */
export async function disconnectGithubAction(): Promise<void> {
  const ctx = await getMagicContextForAction();
  if (!ctx) redirect("/magic/sign-in?next=/magic/connect");
  if (ctx.canWrite) await disconnectGithub(ctx.accountId, ctx.user.id);
  revalidatePath("/magic/connect");
  redirect("/magic/connect?github=disconnected");
}

const repoFormSchema = z.object({
  owner: z.string().trim().max(39).optional(),
  name: z.string().trim().min(1, "Give the repository a name.").max(100),
});

export async function createRepositoryAction(projectId: string, input: { owner?: string; name: string }): Promise<Result<RepositoryInfo>> {
  return withActor(async (actor, ctx) => {
    const parsed = repoFormSchema.safeParse(input);
    if (!parsed.success) throw new MagicError("validation", parsed.error.issues[0]?.message ?? "Check the repository name.");
    if (!(await checkRateLimits([{ key: `magic-repo-create:${ctx.accountId}`, limit: 10, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "You've created a lot of repositories in the last hour. Please wait a little.");
    }
    const repo = await createProjectRepository(actor, String(projectId), { owner: parsed.data.owner || undefined, name: parsed.data.name });
    revalidatePath(`/magic/projects/${projectId}/infrastructure`);
    revalidatePath(`/magic/projects/${projectId}`);
    return repo;
  });
}

export async function linkRepositoryAction(projectId: string, fullName: string): Promise<Result<RepositoryInfo>> {
  return withActor(async (actor) => {
    const repo = await linkRepository(actor, String(projectId), String(fullName ?? "").slice(0, 150));
    revalidatePath(`/magic/projects/${projectId}/infrastructure`);
    return repo;
  });
}

export async function detachRepositoryAction(projectId: string): Promise<Result<true>> {
  return withActor(async (actor) => {
    await detachRepository(actor, String(projectId));
    revalidatePath(`/magic/projects/${projectId}/infrastructure`);
    return true as const;
  });
}

// ── Vercel (Stage 4) ────────────────────────────────────────────────────────

/** Stop Magic using one Vercel installation. Websites keep running. */
export async function disconnectVercelAction(formData: FormData): Promise<void> {
  const ctx = await getMagicContextForAction();
  if (!ctx) redirect("/magic/sign-in?next=/magic/connect");
  const connectionId = String(formData.get("connectionId") ?? "");
  if (ctx.canWrite && /^[0-9a-f-]{36}$/i.test(connectionId)) await disconnectVercel(ctx.accountId, ctx.user.id, connectionId);
  revalidatePath("/magic/connect");
  redirect("/magic/connect?vercel=disconnected");
}

export async function createHostingAction(projectId: string, connectionId?: string): Promise<Result<HostingInfo>> {
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-hosting-create:${ctx.accountId}`, limit: 10, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many hosting set-ups in the last hour. Please wait a little.");
    }
    const id = connectionId && /^[0-9a-f-]{36}$/i.test(connectionId) ? connectionId : undefined;
    const hosting = await createHostingProject(actor, String(projectId), { connectionId: id });
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return hosting;
  });
}

export async function deployLatestAction(projectId: string): Promise<Result<DeploymentInfo>> {
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-deploy:${ctx.accountId}`, limit: 20, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many deployments in the last hour. Please wait a little.");
    }
    const d = await deployLatest(actor, String(projectId));
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return d;
  });
}

export async function detachHostingAction(projectId: string): Promise<Result<true>> {
  return withActor(async (actor) => {
    await detachHosting(actor, String(projectId));
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return true as const;
  });
}

export async function buildLogsAction(projectId: string, deploymentId: string): Promise<Result<{ state: string; lines: string[] }>> {
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-logs:${ctx.user.id}`, limit: 30, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before loading more logs.");
    }
    const r = await getBuildLogs(actor, String(projectId), String(deploymentId).slice(0, 80));
    return { state: r.state, lines: r.lines };
  });
}

// ── Stage 5: Supabase + approvals ──────────────────────────────────────────

const isUuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);

export async function disconnectSupabaseAction(formData: FormData): Promise<void> {
  const ctx = await getMagicContextForAction();
  if (!ctx) redirect("/magic/sign-in?next=/magic/connect");
  const connectionId = String(formData.get("connectionId") ?? "");
  if (ctx.canWrite && isUuid(connectionId)) await disconnectSupabase(ctx.accountId, ctx.user.id, connectionId);
  revalidatePath("/magic/connect");
  redirect("/magic/connect?supabase=disconnected");
}

/** Ask for a database: creates an approval request (nothing at Supabase yet) and returns where to review it. */
export async function requestDatabaseAction(projectId: string, organizationSlug?: string): Promise<Result<{ approvalId: string }>> {
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-db-request:${ctx.accountId}`, limit: 10, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many database requests in the last hour. Please wait a little.");
    }
    const slug = typeof organizationSlug === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(organizationSlug) ? organizationSlug : undefined;
    const { approval } = await requestDatabase(actor, String(projectId), { organizationSlug: slug });
    revalidatePath("/magic", "layout");
    return { approvalId: approval.id };
  });
}

export async function advanceDatabaseAction(projectId: string): Promise<Result<DatabaseInfo | null>> {
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-db-advance:${ctx.user.id}`, limit: 30, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before checking again.");
    }
    const db = await advanceDatabase(actor, String(projectId));
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return db;
  });
}

export async function databaseSchemaAction(projectId: string): Promise<Result<{ tables: TableInfo[] }>> {
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-db-read:${ctx.user.id}`, limit: 30, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before loading the tables again.");
    }
    const { tables } = await getDatabaseSchema(actor, String(projectId));
    return { tables };
  });
}

export async function databaseSecurityAction(projectId: string): Promise<Result<{ tables: number; findings: SecurityFinding[] }>> {
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-db-read:${ctx.user.id}`, limit: 30, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before checking again.");
    }
    if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
    const r = await checkDatabaseSecurity(actor, String(projectId));
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return r;
  });
}

export async function requestMigrationAction(projectId: string, input: { name: string; sql: string; explanation?: string }): Promise<Result<{ approvalId: string }>> {
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-migration-request:${ctx.accountId}`, limit: 20, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many database change requests in the last hour. Please wait a little.");
    }
    const parsed = z.object({ name: z.string().max(80), sql: z.string().max(60_000), explanation: z.string().max(2000).optional() }).safeParse(input);
    if (!parsed.success) throw new MagicError("validation", "Check the change's name and SQL.");
    const { approval } = await requestMigration(actor, String(projectId), parsed.data);
    revalidatePath("/magic", "layout");
    return { approvalId: approval.id };
  });
}

export async function approveAction(approvalId: string, fingerprint: string): Promise<Result<{ projectId: string | null; result: Record<string, unknown> }>> {
  if (!isUuid(approvalId) || typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) return { ok: false, error: "Approval not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-approve:${ctx.user.id}`, limit: 20, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before approving more changes.");
    }
    const { approval, result } = await approveAndRun(actor, approvalId, fingerprint);
    kickAfter(ctx.accountId, approval.project_id);
    revalidatePath("/magic", "layout");
    return { projectId: approval.project_id, result };
  });
}

export async function rejectAction(approvalId: string): Promise<Result<true>> {
  if (!isUuid(approvalId)) return { ok: false, error: "Approval not found." };
  return withActor(async (actor) => {
    if (!(await rejectApproval(actor, approvalId))) throw new MagicError("validation", "This request was already decided or has expired.");
    revalidatePath("/magic", "layout");
    return true as const;
  });
}

// ── Stage 6: setup workflow ────────────────────────────────────────────────

/** After the response is sent, move the website's setup forward (the minute tick would get there too). */
function kickAfter(accountId: string, projectId?: string | null, workflowId?: string) {
  after(async () => {
    try {
      const id = workflowId ?? (await nudgeSetup(accountId, projectId));
      if (id) await runDueJobs({ workflowId: id, budgetMs: 25_000, worker: "kick" });
    } catch (e) {
      console.error("magic kick failed:", safeErrorMessage(e));
    }
  });
}

export async function startSetupAction(projectId: string): Promise<Result<SetupView>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-setup-start:${ctx.accountId}`, limit: 10, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many setups started in the last hour. Please wait a little.");
    }
    const origin = originFromHeaders(await headers());
    const { setup } = await startSetup(actor, projectId, { origin });
    kickAfter(ctx.accountId, projectId, setup.id);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return setup;
  });
}

export async function resumeSetupAction(workflowId: string): Promise<Result<SetupView>> {
  if (!isUuid(workflowId)) return { ok: false, error: "Setup not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-setup-resume:${ctx.user.id}`, limit: 30, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before trying again.");
    }
    const setup = await resumeSetup(actor, workflowId);
    kickAfter(ctx.accountId, setup.projectId, setup.id);
    revalidatePath(`/magic/projects/${setup.projectId}`, "layout");
    return setup;
  });
}

export async function cancelSetupAction(workflowId: string): Promise<Result<SetupView>> {
  if (!isUuid(workflowId)) return { ok: false, error: "Setup not found." };
  return withActor(async (actor) => {
    const setup = await cancelSetup(actor, workflowId);
    revalidatePath(`/magic/projects/${setup.projectId}`, "layout");
    return setup;
  });
}

export async function setupStatusAction(projectId: string): Promise<Result<SetupView | null>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor((actor) => getSetupStatus(actor, projectId));
}

// ── Stage 7a: domains ──────────────────────────────────────────────────────

const domainInput = z.string().trim().min(3).max(300);

export async function connectDomainAction(projectId: string, domain: string, prefer: "apex" | "www" = "apex"): Promise<Result<DomainsOverview>> {
  if (!isUuid(projectId) || !domainInput.safeParse(domain).success) return { ok: false, error: "Enter a domain name, e.g. mybakery.com" };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-domain-connect:${ctx.accountId}`, limit: 20, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many domain changes in the last hour. Please wait a little.");
    }
    const ov = await connectDomain(actor, projectId, domain, { prefer: prefer === "www" ? "www" : "apex" });
    kickAfter(ctx.accountId, projectId);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return ov;
  });
}

export async function checkDomainsAction(projectId: string): Promise<Result<DomainsOverview>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-domain-check:${ctx.user.id}`, limit: 40, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before checking again.");
    }
    const ov = await checkDomains(actor, projectId);
    if (ov.allLive) kickAfter(ctx.accountId, projectId);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return ov;
  });
}

export async function removeDomainAction(projectId: string, hostname: string): Promise<Result<DomainsOverview>> {
  if (!isUuid(projectId) || !domainInput.safeParse(hostname).success) return { ok: false, error: "Address not found." };
  return withActor(async (actor) => {
    const ov = await removeDomain(actor, projectId, hostname);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return ov;
  });
}

export async function domainAvailabilityAction(domain: string): Promise<Result<Availability>> {
  if (!domainInput.safeParse(domain).success) return { ok: false, error: "Enter a domain name, e.g. mybakery.com" };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-domain-search:${ctx.user.id}`, limit: 30, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before searching again.");
    }
    return checkDomainAvailability(actor, domain);
  });
}

/** Ask to buy a domain: creates an approval request (nothing is bought yet) and returns where to review it. */
export async function requestDomainPurchaseAction(projectId: string, input: { domain: string; autoRenew: boolean; contact: Record<string, string> }): Promise<Result<{ approvalId: string }>> {
  if (!isUuid(projectId) || typeof input !== "object" || !input || !domainInput.safeParse(input.domain).success) return { ok: false, error: "Enter a domain name." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-domain-buy-request:${ctx.accountId}`, limit: 10, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many purchase requests in the last hour. Please wait a little.");
    }
    const { approval } = await requestDomainPurchase(actor, projectId, { domain: input.domain, autoRenew: input.autoRenew !== false, contact: input.contact });
    revalidatePath("/magic", "layout");
    return { approvalId: approval.id };
  });
}

// ── Stage 7b: email (Resend) ────────────────────────────────────────────────

export async function disconnectResendAction(formData: FormData): Promise<void> {
  const ctx = await getMagicContextForAction();
  if (!ctx) redirect("/magic/sign-in?next=/magic/connect");
  const connectionId = String(formData.get("connectionId") ?? "");
  if (ctx.canWrite && isUuid(connectionId)) await disconnectResend(ctx.accountId, ctx.user.id, connectionId);
  revalidatePath("/magic/connect");
  redirect("/magic/connect?resend=disconnected");
}

const emailSetupInput = z.object({
  domain: z.string().trim().min(3).max(300),
  fromLocal: z.string().trim().max(64).optional(),
  fromName: z.string().trim().max(80).optional(),
  region: z.enum(["us-east-1", "eu-west-1", "sa-east-1", "ap-northeast-1"]).optional(),
});

export async function configureEmailAction(projectId: string, input: { domain: string; fromLocal?: string; fromName?: string; region?: string }): Promise<Result<EmailView>> {
  const parsed = emailSetupInput.safeParse(input);
  if (!isUuid(projectId) || !parsed.success) return { ok: false, error: "Enter the domain to send email from, e.g. mybakery.com" };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-email-setup:${ctx.accountId}`, limit: 15, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many email changes in the last hour. Please wait a little.");
    }
    const view = await configureEmail(actor, projectId, parsed.data);
    kickAfter(ctx.accountId, projectId);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return view;
  });
}

export async function checkEmailAction(projectId: string): Promise<Result<EmailView>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-email-check:${ctx.user.id}`, limit: 40, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Please wait a minute before checking again.");
    }
    const view = await checkEmail(actor, projectId);
    if (view.complete) kickAfter(ctx.accountId, projectId);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return view;
  });
}

export async function sendTestEmailAction(projectId: string): Promise<Result<EmailView>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-email-test:${ctx.accountId}`, limit: 5, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "That's a lot of test emails. Please wait a while before sending another.");
    }
    const view = await sendTestEmail(actor, projectId);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return view;
  });
}

export async function removeEmailAction(projectId: string): Promise<Result<EmailView>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor) => {
    const view = await removeEmail(actor, projectId);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return view;
  });
}

// ── Stage 8a: health, repairs, rollback ─────────────────────────────────────

export async function runHealthCheckAction(projectId: string): Promise<Result<HealthReport>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-health:${ctx.accountId}`, limit: 20, windowSeconds: 600 }]))) {
      throw new MagicError("limit_reached", "Checked very recently. Please wait a minute.");
    }
    const report = await runHealthCheck(actor, projectId);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return report;
  });
}

const repairKinds = z.array(z.enum(Object.keys(REPAIRS) as [RepairKind, ...RepairKind[]])).min(1).max(6);

export async function executeRepairAction(projectId: string, kinds: RepairKind[], deploymentId?: string | null): Promise<Result<{ results: RepairOutcome[]; report: HealthReport }>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  const parsed = repairKinds.safeParse(kinds);
  if (!parsed.success) return { ok: false, error: "Choose a repair." };
  if (deploymentId && !/^dpl_[A-Za-z0-9]+$/.test(deploymentId)) return { ok: false, error: "That deployment isn't valid." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-repair:${ctx.accountId}`, limit: 10, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many repairs in the last hour. Please try again later.");
    }
    const origin = originFromHeaders(await headers());
    const out = await executeRepairs(actor, projectId, parsed.data, { origin, deploymentId });
    if (out.results.some((r) => r.kickSetup)) kickAfter(ctx.accountId, projectId);
    revalidatePath(`/magic/projects/${projectId}`, "layout");
    return out;
  });
}

export async function requestRollbackAction(projectId: string, input: { deploymentId?: string | null; undo?: boolean }): Promise<Result<{ approvalUrl: string; summary: string }>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  if (input.deploymentId && !/^dpl_[A-Za-z0-9]+$/.test(input.deploymentId)) return { ok: false, error: "That deployment isn't valid." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-rollback:${ctx.accountId}`, limit: 10, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many rollback requests in the last hour. Please try again later.");
    }
    const { approval } = await requestProductionChange(actor, projectId, { mode: input.undo ? "promote" : "rollback", deploymentId: input.deploymentId ?? null });
    const origin = originFromHeaders(await headers());
    return { approvalUrl: approvalUrl(origin, approval.id).replace(origin, ""), summary: approval.summary };
  });
}

// ── Stage 8b: DNS moves, redirects, security audit, backups ─────────────────

async function approvalLink(id: string): Promise<string> {
  const origin = originFromHeaders(await headers());
  return approvalUrl(origin, id).replace(origin, "");
}

async function dnsLimit(accountId: string) {
  if (!(await checkRateLimits([{ key: `magic-dns-approval:${accountId}`, limit: 10, windowSeconds: 3600 }]))) {
    throw new MagicError("limit_reached", "Too many DNS requests in the last hour. Please try again later.");
  }
}

export async function planNameserverMoveAction(projectId: string): Promise<Result<NameserverMovePlan>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-dns-snapshot:${ctx.accountId}`, limit: 20, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many snapshots in the last hour. Please try again later.");
    }
    const plan = await planNameserverMove(actor, projectId);
    revalidatePath(`/magic/projects/${projectId}/domains`);
    return plan;
  });
}

export async function requestDnsZonePrepAction(projectId: string): Promise<Result<{ approvalUrl: string }>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    await dnsLimit(ctx.accountId);
    const { approval } = await requestDnsZonePrep(actor, projectId);
    return { approvalUrl: await approvalLink(approval.id) };
  });
}

export async function listDnsConflictsAction(projectId: string): Promise<Result<{ apex: string; conflicts: Conflict[] }>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor((actor) => listDnsConflicts(actor, projectId));
}

export async function requestRecordFixAction(projectId: string): Promise<Result<{ approvalUrl: string }>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    await dnsLimit(ctx.accountId);
    const { approval } = await requestRecordFix(actor, projectId);
    return { approvalUrl: await approvalLink(approval.id) };
  });
}

export async function requestRedirectsAction(projectId: string, input: { primary: string; permanent?: boolean }): Promise<Result<{ approvalUrl: string }>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  if (typeof input?.primary !== "string" || input.primary.length > 253) return { ok: false, error: "Choose the main address." };
  return withActor(async (actor, ctx) => {
    await dnsLimit(ctx.accountId);
    const { approval } = await requestRedirects(actor, projectId, { primary: input.primary, permanent: input.permanent !== false });
    return { approvalUrl: await approvalLink(approval.id) };
  });
}

export async function runSecurityAuditAction(projectId: string): Promise<Result<SecurityAudit>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-audit:${ctx.accountId}`, limit: 20, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Audited very recently. Please wait a while.");
    }
    const a = await runSecurityAudit(actor, projectId);
    revalidatePath(`/magic/projects/${projectId}/security`);
    return a;
  });
}

export async function createSnapshotAction(projectId: string): Promise<Result<MagicBackupView>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-backup:${ctx.accountId}`, limit: 20, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many snapshots in the last hour. Please try again later.");
    }
    const b = await createConfigSnapshot(actor, projectId);
    revalidatePath(`/magic/projects/${projectId}/backups`);
    return b;
  });
}

export async function planRestoreAction(projectId: string, snapshotId?: string | null): Promise<Result<RestorePlan>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  if (snapshotId && !isUuid(snapshotId)) return { ok: false, error: "That snapshot doesn't exist." };
  return withActor((actor) => planRestore(actor, projectId, { snapshotId: snapshotId ?? null }));
}

export async function requestPitrAction(projectId: string, targetIso: string): Promise<Result<{ approvalUrl: string }>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  const t = Date.parse(targetIso);
  if (!Number.isFinite(t)) return { ok: false, error: "Choose a time to restore to." };
  return withActor(async (actor, ctx) => {
    if (!(await checkRateLimits([{ key: `magic-restore:${ctx.accountId}`, limit: 5, windowSeconds: 3600 }]))) {
      throw new MagicError("limit_reached", "Too many restore requests in the last hour. Please try again later.");
    }
    const { approval } = await requestPitrRestore(actor, projectId, { targetUnix: Math.floor(t / 1000) });
    return { approvalUrl: await approvalLink(approval.id) };
  });
}
