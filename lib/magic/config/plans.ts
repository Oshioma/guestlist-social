// Magic Setup plan catalogue — the single source for plan names, prices,
// limits and feature flags. Marketing copy, the billing page and limit
// enforcement all read from here so they can never drift apart.
//
// Pure data (no server-only imports): safe for client and server code.
// Stripe price ids are resolved from env at checkout time (Stage 9), never
// hard-coded here.

export type MagicPlanId = "free" | "builder" | "agency";

export type MagicFeature =
  | "basic_setup"
  | "manual_health_checks"
  | "advanced_diagnostics"
  | "magic_fix"
  | "monitoring"
  | "backups"
  | "project_memory"
  | "client_organisation"
  | "team_access"
  | "priority_support";

export type MagicPlan = {
  id: MagicPlanId;
  name: string;
  priceMonthlyUsd: number;
  tagline: string;
  maxProjects: number;
  maxMembers: number;
  features: readonly MagicFeature[];
  highlights: readonly string[];
  /** Env var holding the Stripe price id (Stage 9). Null = no checkout. */
  stripePriceEnv: string | null;
};

export const MAGIC_PLANS: readonly MagicPlan[] = [
  {
    id: "free",
    name: "Free",
    priceMonthlyUsd: 0,
    tagline: "Get one website live.",
    maxProjects: 1,
    maxMembers: 1,
    features: ["basic_setup", "manual_health_checks"],
    highlights: ["One website", "Basic infrastructure setup", "Basic manual health checks"],
    stripePriceEnv: null,
  },
  {
    id: "builder",
    name: "Builder",
    priceMonthlyUsd: 19,
    tagline: "For people building more than one thing.",
    maxProjects: 5,
    maxMembers: 1,
    features: [
      "basic_setup",
      "manual_health_checks",
      "advanced_diagnostics",
      "magic_fix",
      "monitoring",
      "backups",
      "project_memory",
    ],
    highlights: [
      "Up to five websites",
      "Advanced diagnostics",
      "Magic Fix",
      "Infrastructure monitoring",
      "Supported backup management",
      "Project memory",
    ],
    stripePriceEnv: "MAGIC_STRIPE_PRICE_BUILDER",
  },
  {
    id: "agency",
    name: "Agency",
    priceMonthlyUsd: 49,
    tagline: "For studios building for clients.",
    maxProjects: 25,
    maxMembers: 10,
    features: [
      "basic_setup",
      "manual_health_checks",
      "advanced_diagnostics",
      "magic_fix",
      "monitoring",
      "backups",
      "project_memory",
      "client_organisation",
      "team_access",
      "priority_support",
    ],
    highlights: [
      "Up to 25 websites",
      "Client project organisation",
      "Advanced management",
      "Team access",
      "Priority support",
    ],
    stripePriceEnv: "MAGIC_STRIPE_PRICE_AGENCY",
  },
];

export function getMagicPlan(id: string | null | undefined): MagicPlan {
  return MAGIC_PLANS.find((p) => p.id === id) ?? MAGIC_PLANS[0];
}

export function planAllows(planId: string | null | undefined, feature: MagicFeature): boolean {
  return getMagicPlan(planId).features.includes(feature);
}

export function formatPlanPrice(plan: MagicPlan): string {
  return plan.priceMonthlyUsd === 0 ? "$0" : `$${plan.priceMonthlyUsd}`;
}

// ── Effective plan (Stage 9) ────────────────────────────────────────────────

/** Subscription statuses that keep paid features switched on. past_due keeps
 * them on while Stripe retries the card (Stripe's own dunning decides when
 * the subscription is finally canceled). */
export const ENTITLED_STATUSES = ["active", "trialing", "past_due"] as const;

export type SubscriptionLike = {
  plan_id?: string | null;
  status?: string | null;
  comp_plan_id?: string | null;
  comp_until?: string | null;
} | null | undefined;

function rank(id: MagicPlanId): number {
  return id === "agency" ? 2 : id === "builder" ? 1 : 0;
}

/**
 * The plan an account is entitled to right now: the best of
 *   - its paid subscription (only while entitled),
 *   - a complimentary plan granted by support (only until it expires),
 *   - the plan on the account row (normally "free").
 * Pure: every caller (web, MCP, workflow engine, scheduled checks) uses this.
 */
export function effectivePlanId(accountPlanId: string | null | undefined, sub: SubscriptionLike, now: Date = new Date()): MagicPlanId {
  const candidates: MagicPlanId[] = [getMagicPlan(accountPlanId).id];
  if (sub?.plan_id && sub.status && (ENTITLED_STATUSES as readonly string[]).includes(sub.status)) {
    candidates.push(getMagicPlan(sub.plan_id).id);
  }
  if (sub?.comp_plan_id && (!sub.comp_until || new Date(sub.comp_until).getTime() > now.getTime())) {
    candidates.push(getMagicPlan(sub.comp_plan_id).id);
  }
  return candidates.reduce((best, id) => (rank(id) > rank(best) ? id : best), "free" as MagicPlanId);
}

/** Paid plans in display order. */
export function paidPlans(): MagicPlan[] {
  return MAGIC_PLANS.filter((p) => p.stripePriceEnv !== null);
}

/** The plan that unlocks a feature most cheaply (for upgrade messages). */
export function cheapestPlanWith(feature: MagicFeature): MagicPlan | null {
  return MAGIC_PLANS.find((p) => p.features.includes(feature)) ?? null;
}

export const FEATURE_LABELS: Record<MagicFeature, string> = {
  basic_setup: "Basic setup",
  manual_health_checks: "Manual health checks",
  advanced_diagnostics: "Advanced diagnostics",
  magic_fix: "Magic Fix",
  monitoring: "Daily monitoring",
  backups: "Backup management",
  project_memory: "Project memory",
  client_organisation: "Client organisation",
  team_access: "Team access",
  priority_support: "Priority support",
};
