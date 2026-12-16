// Pure billing rules (Stage 9): Stripe status mapping, price → plan, MRR and
// the launch funnel. No I/O, so every rule here is unit-tested directly.

import { MAGIC_PLANS, ENTITLED_STATUSES, getMagicPlan, type MagicPlanId } from "./config/plans";

export type MagicSubStatus = "active" | "trialing" | "past_due" | "canceled" | "incomplete";

/** Stripe subscription status → the statuses magic_subscriptions allows. */
export function mapStripeStatus(status: string): MagicSubStatus {
  switch (status) {
    case "active":
    case "trialing":
    case "past_due":
    case "canceled":
    case "incomplete":
      return status;
    case "unpaid":
      // Stripe has stopped retrying but hasn't canceled: keep the customer
      // flagged as owing, not entitled to a fresh period. Treated as past_due
      // so features stay on until Stripe cancels (its dunning settings decide).
      return "past_due";
    case "incomplete_expired":
    case "paused":
    default:
      return "canceled";
  }
}

export function isEntitled(status: string | null | undefined): boolean {
  return Boolean(status && (ENTITLED_STATUSES as readonly string[]).includes(status));
}

/** Which Magic plan a Stripe price id is for, from the configured env. Null = not a Magic price. */
export function planForPrice(priceId: string | null | undefined, env: Record<string, string | undefined>): MagicPlanId | null {
  if (!priceId) return null;
  for (const plan of MAGIC_PLANS) {
    if (plan.stripePriceEnv && env[plan.stripePriceEnv] && env[plan.stripePriceEnv] === priceId) return plan.id;
  }
  return null;
}

export function priceForPlan(planId: string, env: Record<string, string | undefined>): string | null {
  const plan = MAGIC_PLANS.find((p) => p.id === planId);
  if (!plan?.stripePriceEnv) return null;
  return env[plan.stripePriceEnv] || null;
}

/** Stripe moved current_period_end onto subscription items; read either. Seconds → ISO. */
export function subscriptionPeriodEnd(sub: { current_period_end?: unknown; items?: { data?: Array<{ current_period_end?: unknown }> } }): string | null {
  const top = typeof sub.current_period_end === "number" ? sub.current_period_end : null;
  const item = sub.items?.data?.[0];
  const fromItem = item && typeof item.current_period_end === "number" ? item.current_period_end : null;
  const secs = top ?? fromItem;
  return secs === null ? null : new Date(secs * 1000).toISOString();
}

/**
 * Should a Stripe update overwrite the stored subscription? Not when it is an
 * older subscription ending while a different, newer one is still entitled
 * (someone canceled and re-subscribed; the old cancel event arrives later).
 */
export function shouldApplySubscription(
  stored: { stripe_subscription_id: string | null; status: string | null } | null,
  incoming: { id: string; status: MagicSubStatus }
): boolean {
  if (!stored || !stored.stripe_subscription_id || stored.stripe_subscription_id === incoming.id) return true;
  if (isEntitled(stored.status) && !isEntitled(incoming.status)) return false;
  return true;
}

// ── Admin metrics ───────────────────────────────────────────────────────────

export type SubscriptionMetricRow = {
  plan_id: string;
  status: string;
  stripe_subscription_id: string | null;
  comp_plan_id?: string | null;
  comp_until?: string | null;
  canceled_at?: string | null;
};

export type RevenueSummary = {
  mrrUsd: number;
  paying: Record<MagicPlanId, number>;
  pastDue: number;
  comped: number;
  canceledLast30: number;
};

/** MRR from paid, entitled Stripe subscriptions at list price. Comped accounts aren't revenue. */
export function revenueSummary(rows: SubscriptionMetricRow[], now: Date = new Date()): RevenueSummary {
  const paying: Record<MagicPlanId, number> = { free: 0, builder: 0, agency: 0 };
  let mrr = 0;
  let pastDue = 0;
  let comped = 0;
  let canceledLast30 = 0;
  const monthAgo = now.getTime() - 30 * 86_400_000;
  for (const r of rows) {
    const plan = getMagicPlan(r.plan_id);
    if (r.stripe_subscription_id && isEntitled(r.status) && plan.priceMonthlyUsd > 0) {
      paying[plan.id] += 1;
      mrr += plan.priceMonthlyUsd;
      if (r.status === "past_due") pastDue += 1;
    }
    if (r.comp_plan_id && (!r.comp_until || new Date(r.comp_until).getTime() > now.getTime())) comped += 1;
    if (r.canceled_at && new Date(r.canceled_at).getTime() >= monthAgo) canceledLast30 += 1;
  }
  return { mrrUsd: mrr, paying, pastDue, comped, canceledLast30 };
}

export type FunnelCounts = {
  accounts: number;
  withProject: number;
  planReady: number;
  setupCompleted: number;
  live: number;
  paying: number;
};

export type FunnelStage = { key: keyof FunnelCounts; label: string; count: number; ofPrevious: number | null; ofTop: number | null };

const FUNNEL_LABELS: Record<keyof FunnelCounts, string> = {
  accounts: "Signed up",
  withProject: "Started a website",
  planReady: "Plan ready",
  setupCompleted: "Setup completed",
  live: "Live",
  paying: "Paying",
};

/** Conversion between consecutive stages, as whole percentages. */
export function funnel(c: FunnelCounts): FunnelStage[] {
  const keys: (keyof FunnelCounts)[] = ["accounts", "withProject", "planReady", "setupCompleted", "live", "paying"];
  const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : null);
  return keys.map((key, i) => ({
    key,
    label: FUNNEL_LABELS[key],
    count: c[key],
    ofPrevious: i === 0 ? null : pct(c[key], c[keys[i - 1]]),
    ofTop: i === 0 ? null : pct(c[key], c.accounts),
  }));
}

// ── Usage ───────────────────────────────────────────────────────────────────

export function startOfMonthUtc(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Group raw usage rows into per-event totals, biggest first. */
export function totalUsage(rows: { event: string; quantity: number }[]): { event: string; total: number }[] {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.event, (m.get(r.event) ?? 0) + (r.quantity || 0));
  return [...m.entries()].map(([event, total]) => ({ event, total })).sort((a, b) => b.total - a.total || a.event.localeCompare(b.event));
}

/** Friendly label for a usage event name. */
export function usageLabel(event: string): string {
  if (event.startsWith("mcp:")) return `Claude: ${event.slice(4).replace(/^magic_/, "").replace(/_/g, " ")}`;
  const known: Record<string, string> = {
    "project.created": "Websites created",
    "health.check": "Health checks",
    "workflow.started": "Setups started",
    "deploy.triggered": "Deployments",
    "snapshot.created": "Configuration snapshots",
    "security.audit": "Security audits",
  };
  return known[event] ?? event;
}

/** Normalise an over-limit situation for the billing page. */
export function overLimit(projectCount: number, planId: string): { over: boolean; by: number; max: number } {
  const max = getMagicPlan(planId).maxProjects;
  return { over: projectCount > max, by: Math.max(0, projectCount - max), max };
}
