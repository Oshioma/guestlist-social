// Platform admin metrics (Stage 9): revenue, the launch funnel and usage.
// Platform admins only: callers check isMagicPlatformAdmin first. Aggregates
// only; nothing customer-identifying leaves this module.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { funnel, revenueSummary, type FunnelStage, type RevenueSummary, type SubscriptionMetricRow } from "../billing-rules";

const CAP = 20000;

function distinct(rows: { account_id: unknown }[] | null): number {
  return new Set((rows ?? []).map((r) => r.account_id as string)).size;
}

export type PlatformMetrics = {
  revenue: RevenueSummary;
  funnel: FunnelStage[];
  usage30: { event: string; total: number; accounts: number }[];
  webhookFailures: number;
  capped: boolean;
};

export async function platformMetrics(now: Date = new Date()): Promise<PlatformMetrics> {
  const admin = createAdminClient();
  const since30 = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const [accounts, subs, withProject, planReady, completed, live, usage, webhookFailures] = await Promise.all([
    admin.from("magic_accounts").select("id", { count: "exact", head: true }),
    admin.from("magic_subscriptions").select("plan_id, status, stripe_subscription_id, comp_plan_id, comp_until, canceled_at").limit(CAP),
    admin.from("magic_projects").select("account_id").neq("status", "archived").limit(CAP),
    admin.from("magic_projects").select("account_id").not("setup_plan", "is", null).limit(CAP),
    admin.from("magic_workflows").select("account_id").eq("status", "completed").limit(CAP),
    admin.from("magic_projects").select("account_id").in("status", ["active", "attention"]).not("live_url", "is", null).limit(CAP),
    admin.rpc("magic_usage_top", { p_since: since30, p_limit: 15 }),
    admin.from("magic_webhook_events").select("id", { count: "exact", head: true }).eq("status", "failed").gte("received_at", since30),
  ]);
  const subRows = (subs.data ?? []) as SubscriptionMetricRow[];
  const revenue = revenueSummary(subRows, now);
  const paying = revenue.paying.builder + revenue.paying.agency;
  const capped = [subs, withProject, planReady, completed, live].some((r) => (r.data?.length ?? 0) >= CAP);
  return {
    revenue,
    funnel: funnel({
      accounts: accounts.count ?? 0,
      withProject: distinct(withProject.data),
      planReady: distinct(planReady.data),
      setupCompleted: distinct(completed.data),
      live: distinct(live.data),
      paying,
    }),
    usage30: ((usage.data ?? []) as { event: string; total: number | string; accounts: number | string }[]).map((u) => ({
      event: u.event,
      total: Number(u.total),
      accounts: Number(u.accounts),
    })),
    webhookFailures: webhookFailures.count ?? 0,
    capped,
  };
}
