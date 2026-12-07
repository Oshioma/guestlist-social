"use server";

// Server actions for the Magic Setup web app. Each one re-derives the caller's
// account from the session (never from form input), validates its input, and
// delegates to the shared service in lib/magic/server, the same code the MCP
// tools use.

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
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
import { detectDnsProvider, type DnsDetection } from "@/lib/magic/dns/detect";
import { safeErrorMessage } from "@/lib/magic/redact";
import type { OnboardingStepId } from "@/lib/magic/requirements";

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
