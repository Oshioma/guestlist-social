"use server";

// Stage 9 server actions: billing (Stripe Checkout + portal), Stripe keys for
// a customer's website, and audited platform-support actions. Each re-derives
// the caller from the session, never from form input.

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { checkRateLimits } from "@/lib/auth/rate-limit";
import { getMagicContextForAction, type MagicContext } from "@/lib/magic/server/context";
import { MagicError, type Actor } from "@/lib/magic/server/projects";
import { safeErrorMessage } from "@/lib/magic/redact";
import { originFromHeaders } from "@/lib/magic/mcp/http";
import { openPortal, startCheckout } from "@/lib/magic/server/billing";
import { forgetStripe, saveStripeKeys } from "@/lib/magic/server/payments";
import { grantComp, revokeComp, resumeWorkflowForCustomer } from "@/lib/magic/server/support";

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

const isUuid = (v: unknown): v is string => typeof v === "string" && z.uuid().safeParse(v).success;

async function run<T>(fn: (ctx: MagicContext, actor: Actor) => Promise<T>): Promise<Result<T>> {
  const ctx = await getMagicContextForAction();
  if (!ctx) return { ok: false, error: "Your session has ended. Please sign in again." };
  const actor: Actor = { accountId: ctx.accountId, userId: ctx.user.id, supabase: ctx.supabase, plan: ctx.plan, canWrite: ctx.canWrite, via: "user" };
  try {
    return { ok: true, data: await fn(ctx, actor) };
  } catch (e) {
    if (e instanceof MagicError) return { ok: false, error: e.message };
    // Never log the error object itself here: a Stripe/Vercel error could echo request data.
    console.error("magic commercial action failed:", safeErrorMessage(e));
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}

async function limit(key: string, max: number, windowSeconds: number, message: string) {
  if (!(await checkRateLimits([{ key, limit: max, windowSeconds }]))) throw new MagicError("limit_reached", message);
}

// ── Billing ─────────────────────────────────────────────────────────────────

export async function startCheckoutAction(planId: string): Promise<Result<{ url: string }>> {
  if (planId !== "builder" && planId !== "agency") return { ok: false, error: "Choose the Builder or Agency plan." };
  return run(async (ctx) => {
    await limit(`magic-checkout:${ctx.accountId}`, 10, 3600, "Too many checkout attempts. Please try again later.");
    const origin = originFromHeaders(await headers());
    const out = await startCheckout({ accountId: ctx.accountId, userId: ctx.user.id, email: ctx.user.email ?? null, role: ctx.role }, ctx.accountName, planId, origin);
    return { url: out.url };
  });
}

export async function openPortalAction(): Promise<Result<{ url: string }>> {
  return run(async (ctx) => {
    await limit(`magic-portal:${ctx.accountId}`, 20, 3600, "Too many attempts. Please try again later.");
    const origin = originFromHeaders(await headers());
    return { url: await openPortal({ accountId: ctx.accountId, userId: ctx.user.id, email: ctx.user.email ?? null, role: ctx.role }, origin) };
  });
}

// ── Stripe keys for a website ───────────────────────────────────────────────

const keysSchema = z.object({
  secretKey: z.string().max(300),
  publishableKey: z.string().max(300),
  allowLive: z.boolean(),
  replaceExisting: z.boolean(),
});

export async function saveStripeKeysAction(
  projectId: string,
  input: z.input<typeof keysSchema>
): Promise<Result<{ accountName: string; mode: "test" | "live"; configured: string[] }>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  const parsed = keysSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the form and try again." };
  return run(async (ctx, actor) => {
    await limit(`magic-stripe-keys:${ctx.accountId}`, 10, 3600, "Too many attempts in the last hour. Please try again later.");
    const out = await saveStripeKeys(actor, projectId, parsed.data);
    revalidatePath(`/magic/projects/${projectId}/payments`);
    return out;
  });
}

export async function forgetStripeAction(projectId: string): Promise<Result<null>> {
  if (!isUuid(projectId)) return { ok: false, error: "Website not found." };
  return run(async (_ctx, actor) => {
    await forgetStripe(actor, projectId);
    revalidatePath(`/magic/projects/${projectId}/payments`);
    return null;
  });
}

// ── Platform support (platform admins only; checked in the service) ─────────

export async function grantCompAction(accountId: string, input: { planId: string; until?: string; reason: string }): Promise<Result<null>> {
  if (!isUuid(accountId)) return { ok: false, error: "That account doesn't exist." };
  return run(async (ctx) => {
    await grantComp(ctx.user.id, accountId, { planId: input.planId as "builder" | "agency", until: input.until, reason: input.reason });
    revalidatePath(`/magic/admin/accounts/${accountId}`);
    return null;
  });
}

export async function revokeCompAction(accountId: string, reason: string): Promise<Result<null>> {
  if (!isUuid(accountId)) return { ok: false, error: "That account doesn't exist." };
  return run(async (ctx) => {
    await revokeComp(ctx.user.id, accountId, reason);
    revalidatePath(`/magic/admin/accounts/${accountId}`);
    return null;
  });
}

export async function supportResumeWorkflowAction(accountId: string, workflowId: string, reason: string): Promise<Result<null>> {
  if (!isUuid(accountId) || !isUuid(workflowId)) return { ok: false, error: "That setup doesn't exist." };
  return run(async (ctx) => {
    await limit(`magic-support-resume:${ctx.user.id}`, 30, 3600, "Too many retries in the last hour.");
    await resumeWorkflowForCustomer(ctx.user.id, accountId, workflowId, reason);
    revalidatePath(`/magic/admin/accounts/${accountId}`);
    return null;
  });
}
