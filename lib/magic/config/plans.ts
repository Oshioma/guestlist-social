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
