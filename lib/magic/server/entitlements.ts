// Plan resolution + feature gating (Stage 9).
//
// One loader for every way into Magic (website, MCP, workflow engine,
// scheduled checks) so a subscription change takes effect everywhere at once.
// Gates only bite once billing is live: while nobody can upgrade, locking
// features behind a plan would just strand people.

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  effectivePlanId,
  getMagicPlan,
  cheapestPlanWith,
  FEATURE_LABELS,
  type MagicFeature,
  type MagicPlan,
} from "../config/plans";
import { MagicError, type Actor } from "./projects";
import { usageThisMonth } from "./usage";
import { usageLabel } from "../billing-rules";

export const SUBSCRIPTION_PLAN_COLUMNS = "plan_id, status, comp_plan_id, comp_until";

/**
 * The account's effective plan. `client` may be the session client (RLS lets
 * members read their own subscription) or the service role; either way the
 * query is filtered by account id.
 */
export async function loadAccountPlan(client: SupabaseClient, accountId: string, accountPlanId?: string | null): Promise<MagicPlan> {
  let base = accountPlanId;
  if (base === undefined) {
    const { data } = await client.from("magic_accounts").select("plan_id").eq("id", accountId).maybeSingle<{ plan_id: string }>();
    base = data?.plan_id ?? "free";
  }
  const { data: sub } = await client
    .from("magic_subscriptions")
    .select(SUBSCRIPTION_PLAN_COLUMNS)
    .eq("account_id", accountId)
    .maybeSingle<{ plan_id: string; status: string; comp_plan_id: string | null; comp_until: string | null }>();
  return getMagicPlan(effectivePlanId(base, sub));
}

export const BILLING_ENV = ["STRIPE_SECRET_KEY", "MAGIC_STRIPE_WEBHOOK_SECRET", "MAGIC_STRIPE_PRICE_BUILDER", "MAGIC_STRIPE_PRICE_AGENCY"] as const;

/** Names (never values) of the billing env vars that aren't set. */
export function billingMissingEnv(): string[] {
  return BILLING_ENV.filter((k) => !process.env[k]);
}

/** True once Magic's own Stripe checkout and webhook are configured. */
export function billingLive(): boolean {
  return billingMissingEnv().length === 0;
}

/** Whether a plan has a feature, taking "billing not live yet" into account. */
export function featureEnabled(plan: MagicPlan, feature: MagicFeature): boolean {
  if (!billingLive()) return true;
  return plan.features.includes(feature);
}

export function upgradeMessage(feature: MagicFeature): string {
  const plan = cheapestPlanWith(feature);
  const label = FEATURE_LABELS[feature];
  return plan
    ? `${label} is part of the ${plan.name} plan. Upgrade on the Billing page to use it.`
    : `${label} isn't available on your plan.`;
}

/** Throw limit_reached when the actor's plan doesn't include `feature`. */
export function requireFeature(actor: Pick<Actor, "plan">, feature: MagicFeature): void {
  if (!featureEnabled(actor.plan, feature)) throw new MagicError("limit_reached", upgradeMessage(feature));
}

export type BillingSummary = {
  plan: MagicPlan;
  projects: number;
  overLimit: number;
  billingLive: boolean;
  subscription: { status: string; renews: string | null; cancelAtPeriodEnd: boolean } | null;
  comp: { plan: string; until: string | null } | null;
  features: string[];
  locked: string[];
  usage: { event: string; label: string; total: number }[];
};

/** Plan, limits and usage for one account (MCP + pages). Filtered by account id. */
export async function getBillingSummary(actor: Pick<Actor, "accountId" | "supabase" | "plan">): Promise<BillingSummary> {
  const [{ count }, { data: sub }, usage] = await Promise.all([
    actor.supabase.from("magic_projects").select("id", { count: "exact", head: true }).eq("account_id", actor.accountId).neq("status", "archived"),
    actor.supabase
      .from("magic_subscriptions")
      .select("plan_id, status, stripe_subscription_id, current_period_end, cancel_at_period_end, comp_plan_id, comp_until")
      .eq("account_id", actor.accountId)
      .maybeSingle<{ plan_id: string; status: string; stripe_subscription_id: string | null; current_period_end: string | null; cancel_at_period_end: boolean; comp_plan_id: string | null; comp_until: string | null }>(),
    usageThisMonth(actor.supabase, actor.accountId),
  ]);
  const projects = count ?? 0;
  const live = billingLive();
  const all = Object.keys(FEATURE_LABELS) as MagicFeature[];
  const compActive = Boolean(sub?.comp_plan_id && (!sub.comp_until || new Date(sub.comp_until).getTime() > Date.now()));
  return {
    plan: actor.plan,
    projects,
    overLimit: Math.max(0, projects - actor.plan.maxProjects),
    billingLive: live,
    subscription:
      sub?.stripe_subscription_id
        ? { status: sub.status, renews: sub.current_period_end, cancelAtPeriodEnd: sub.cancel_at_period_end }
        : null,
    comp: compActive && sub ? { plan: getMagicPlan(sub.comp_plan_id).name, until: sub.comp_until } : null,
    features: actor.plan.features.map((f) => FEATURE_LABELS[f]),
    locked: live ? all.filter((f) => !actor.plan.features.includes(f)).map((f) => FEATURE_LABELS[f]) : [],
    usage: usage.totals.slice(0, 10).map((u) => ({ ...u, label: usageLabel(u.event) })),
  };
}
