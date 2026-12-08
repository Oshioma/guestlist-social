// Onboarding questions and the deterministic requirements → setup-plan logic.
//
// This is the "Claude says what, Magic decides how" boundary: the website and
// the MCP tools both write answers into the same `requirements` object, and
// inferSetupPlan() turns them into a plan with plain rules. No LLM decides
// which infrastructure gets created.
//
// Pure module: safe for client and server code.

import { z } from "zod";
import { normalizeHostname, classifyDomainWorkflow, type DomainWorkflow } from "./domains";
import type { MagicProviderId } from "./config/providers";

export const SITE_TYPES = [
  { id: "business", label: "Business website", hint: "Show what you do and how to get in touch" },
  { id: "shop", label: "Online shop", hint: "Sell products online" },
  { id: "booking", label: "Booking website", hint: "Let people book appointments or tables" },
  { id: "social", label: "Social network", hint: "People sign up, post and connect" },
  { id: "membership", label: "Membership website", hint: "Members-only content or community" },
  { id: "saas", label: "SaaS application", hint: "Software people sign up to use" },
  { id: "personal", label: "Personal website", hint: "Portfolio, blog or CV" },
  { id: "other", label: "Something else", hint: "Tell us in your own words" },
] as const;

export type SiteType = (typeof SITE_TYPES)[number]["id"];
const SITE_TYPE_IDS = SITE_TYPES.map((s) => s.id) as [SiteType, ...SiteType[]];

export type YesNoUnsure = "yes" | "no" | "unsure";

export const requirementsSchema = z.object({
  siteType: z.enum(SITE_TYPE_IDS).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(1000).optional(),
  hasDomain: z.enum(["yes", "no", "unsure"]).optional(),
  domain: z
    .string()
    .trim()
    .max(300)
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return undefined;
      const h = normalizeHostname(v);
      if (!h) {
        ctx.addIssue({ code: "custom", message: "That doesn't look like a domain name, e.g. mybakery.com" });
        return z.NEVER;
      }
      return h;
    }),
  needsAccounts: z.enum(["yes", "no", "unsure"]).optional(),
  needsEmail: z.enum(["yes", "no", "unsure"]).optional(),
  needsPayments: z.enum(["yes", "no", "unsure"]).optional(),
});

/** Answers collected so far. Every field is optional until answered. */
export type Requirements = {
  siteType?: SiteType;
  name?: string;
  description?: string;
  hasDomain?: YesNoUnsure;
  /** Normalised hostname (see normalizeHostname). */
  domain?: string;
  needsAccounts?: YesNoUnsure;
  needsEmail?: YesNoUnsure;
  needsPayments?: YesNoUnsure;
};

export type OnboardingStepId =
  | "site_type"
  | "name"
  | "description"
  | "domain"
  | "accounts"
  | "email"
  | "payments"
  | "review";

export type OnboardingStep = {
  id: OnboardingStepId;
  question: string;
  help: string;
};

/** One question at a time, in this order. */
export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  { id: "site_type", question: "What would you like to build?", help: "Pick the closest. You can change it later." },
  { id: "name", question: "What's it called?", help: "Your business or project name is perfect." },
  {
    id: "description",
    question: "Describe it in a sentence or two.",
    help: "Who is it for and what should people be able to do? Plain words are best.",
  },
  {
    id: "domain",
    question: "Do you already own a domain name?",
    help: "A domain is your web address, like mybakery.com. You don't need one to start.",
  },
  {
    id: "accounts",
    question: "Will people need to sign up and log in?",
    help: "For example, customers with their own account, or members-only pages.",
  },
  {
    id: "email",
    question: "Should your website send emails?",
    help: "Things like welcome emails, booking confirmations or contact-form messages.",
  },
  {
    id: "payments",
    question: "Will your website take payments?",
    help: "Card payments for products, bookings or subscriptions.",
  },
  { id: "review", question: "Here's what Magic recommends.", help: "Nothing is created until you say go." },
];

export function stepIndex(id: string): number {
  const i = ONBOARDING_STEPS.findIndex((s) => s.id === id);
  return i < 0 ? 0 : i;
}

/** The first unanswered step: lets web and Claude resume at the same place. */
export function nextUnansweredStep(r: Requirements): OnboardingStepId {
  if (!r.siteType) return "site_type";
  if (!r.name) return "name";
  if (r.description === undefined) return "description";
  if (!r.hasDomain || (r.hasDomain === "yes" && !r.domain)) return "domain";
  if (!r.needsAccounts) return "accounts";
  if (!r.needsEmail) return "email";
  if (!r.needsPayments) return "payments";
  return "review";
}

// Site types that inherently store user data or need accounts.
const DATA_SITE_TYPES: SiteType[] = ["shop", "booking", "social", "membership", "saas"];
const ACCOUNT_SITE_TYPES: SiteType[] = ["social", "membership", "saas"];

/** Suggested default for the "accounts" question, from the site type. */
export function suggestedAccountsAnswer(siteType: SiteType | undefined): YesNoUnsure | undefined {
  if (!siteType) return undefined;
  if (ACCOUNT_SITE_TYPES.includes(siteType)) return "yes";
  if (siteType === "business" || siteType === "personal") return "no";
  return undefined;
}

export type Necessity = "required" | "recommended" | "optional" | "not_needed";

export type PlannedService = {
  provider: MagicProviderId;
  necessity: Necessity;
  reason: string;
};

export type StarterTemplateId = "static-business" | "fullstack-auth" | "booking" | "saas";

export type SetupPlan = {
  version: 1;
  template: StarterTemplateId;
  templateLabel: string;
  services: PlannedService[];
  domainWorkflow: DomainWorkflow;
  domain: string | null;
  features: { auth: boolean; database: boolean; email: boolean; payments: boolean };
  /** Plain-English bullet list for the review screen and Claude. */
  summary: string[];
  costNotes: string[];
};

const TEMPLATE_LABELS: Record<StarterTemplateId, string> = {
  "static-business": "Business website (no database)",
  "fullstack-auth": "Website with user accounts",
  booking: "Booking website",
  saas: "SaaS application",
};

const truthy = (v: YesNoUnsure | undefined) => v === "yes";

/**
 * Deterministic plan from requirements. "unsure" never provisions a paid or
 * optional service on its own; the plan marks it optional instead.
 */
export function inferSetupPlan(r: Requirements): SetupPlan {
  const siteType: SiteType = r.siteType ?? "other";
  const auth = truthy(r.needsAccounts) || ACCOUNT_SITE_TYPES.includes(siteType);
  const database = auth || DATA_SITE_TYPES.includes(siteType);
  const email = truthy(r.needsEmail);
  const payments = truthy(r.needsPayments);

  let template: StarterTemplateId;
  if (siteType === "booking") template = "booking";
  else if (siteType === "saas") template = "saas";
  else if (database) template = "fullstack-auth";
  else template = "static-business";

  const services: PlannedService[] = [
    { provider: "github", necessity: "required", reason: "Stores your website's code in your own account." },
    {
      provider: "vercel",
      necessity: "required",
      reason: r.domain
        ? `Hosts your website and connects ${r.domain}.`
        : "Hosts your website and gives you a live address straight away.",
    },
  ];

  if (database) {
    services.push({
      provider: "supabase",
      necessity: "required",
      reason: auth
        ? "Stores your data and handles sign-up, log-in and password reset."
        : "Stores your website's information (orders, bookings and so on).",
    });
  } else if (r.needsAccounts === "unsure") {
    services.push({
      provider: "supabase",
      necessity: "optional",
      reason: "Only needed if you later want user accounts or to store information.",
    });
  } else {
    services.push({ provider: "supabase", necessity: "not_needed", reason: "Your website doesn't need a database yet." });
  }

  if (email) {
    services.push({ provider: "resend", necessity: "required", reason: "Sends your website's emails reliably." });
  } else if (auth) {
    services.push({
      provider: "resend",
      necessity: "recommended",
      reason:
        "Account emails (like password resets) work without it for testing, but Supabase's built-in sender is heavily rate-limited. Resend makes them reliable.",
    });
  } else {
    services.push({ provider: "resend", necessity: "not_needed", reason: "Your website doesn't send emails yet." });
  }

  if (payments) {
    services.push({ provider: "stripe", necessity: "required", reason: "Takes card payments securely." });
  } else if (r.needsPayments === "unsure" || siteType === "shop") {
    services.push({ provider: "stripe", necessity: "optional", reason: "Add it when you're ready to take payments." });
  }

  const hasDomain = r.hasDomain === "yes" && !!r.domain;
  const domainWorkflow = classifyDomainWorkflow({ hasDomain });

  const summary: string[] = [
    `Starter: ${TEMPLATE_LABELS[template]}.`,
    "A private GitHub repository in your account, holding your website's code.",
    hasDomain
      ? `A Vercel project that publishes your website, first on a free .vercel.app address, then on ${r.domain}.`
      : "A Vercel project that publishes your website on a free .vercel.app address.",
  ];
  if (database) summary.push("A Supabase database with security rules switched on.");
  if (auth) summary.push("Sign-up, log-in, log-out and password reset, ready to use.");
  if (email) summary.push("Email sending through Resend, verified for your domain.");
  if (payments) summary.push("Stripe payments, starting in test mode.");
  summary.push("Project notes in your repository so Claude always knows how your website works.");

  const costNotes = [
    "Magic Setup's own plan is separate from GitHub, Vercel, Supabase and Resend, which bill you directly if you go beyond their free plans.",
    "Vercel's free Hobby plan is for personal, non-commercial use. A business website usually needs Vercel Pro.",
  ];
  if (database) costNotes.push("Supabase's free plan pauses inactive projects. Always-on projects need a paid plan.");
  if (payments) costNotes.push("Stripe takes a fee from each payment.");

  return {
    version: 1,
    template,
    templateLabel: TEMPLATE_LABELS[template],
    services,
    domainWorkflow,
    domain: hasDomain ? (r.domain ?? null) : null,
    features: { auth, database, email, payments },
    summary,
    costNotes,
  };
}

/** URL-safe slug for a project name. */
export function slugify(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return s || "website";
}
