// The Magic setup workflow: a fixed, ordered list of steps whose inclusion is
// decided by the setup plan. The engine (Stage 6) executes these steps; Claude
// never invents infrastructure operations. It can only ask for a workflow to
// start, check its status, or approve a step that needs approval.
//
// Pure module: safe for client and server code.

import type { SetupPlan } from "../requirements";

export const WORKFLOW_STATUSES = [
  "pending",
  "awaiting_authorisation",
  "awaiting_approval",
  "queued",
  "running",
  "retrying",
  "awaiting_external_verification",
  "failed",
  "partially_complete",
  "completed",
  "cancelled",
] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const TERMINAL_STATUSES: WorkflowStatus[] = ["failed", "completed", "cancelled"];

export const WORKFLOW_STATUS_COPY: Record<WorkflowStatus, string> = {
  pending: "Not started",
  awaiting_authorisation: "Waiting for you to connect an account",
  awaiting_approval: "Waiting for your approval",
  queued: "Queued",
  running: "Working on it",
  retrying: "Retrying",
  awaiting_external_verification: "Waiting for a provider to confirm",
  failed: "Needs attention",
  partially_complete: "Partly done",
  completed: "Done",
  cancelled: "Cancelled",
};

export type StepKey =
  | "collect_requirements"
  | "determine_services"
  | "check_authorisations"
  | "request_authorisations"
  | "create_repository"
  | "initialise_starter"
  | "create_database"
  | "apply_migrations"
  | "create_hosting_project"
  | "configure_environment"
  | "connect_repository_to_hosting"
  | "deploy"
  | "verify_website"
  | "configure_domain"
  | "configure_email"
  | "verify_authentication"
  | "security_checks"
  | "generate_documentation"
  | "complete";

export type StepDefinition = {
  key: StepKey;
  title: string;
  /** Plain-English line shown in Simple mode. */
  plain: string;
  provider?: "github" | "vercel" | "supabase" | "resend";
  /** Needs explicit customer approval before running (cost or disruption). */
  requiresApproval?: boolean;
  /** Included for this plan? */
  when?: (plan: SetupPlan) => boolean;
  maxAttempts: number;
  /** Per-attempt timeout for the job runner, ms. */
  timeoutMs: number;
};

const ALWAYS = () => true;

export const STEP_DEFINITIONS: readonly StepDefinition[] = [
  { key: "collect_requirements", title: "Collect requirements", plain: "Understand what you want to build", maxAttempts: 1, timeoutMs: 5_000 },
  { key: "determine_services", title: "Determine services", plain: "Choose the right accounts and starter", maxAttempts: 1, timeoutMs: 5_000 },
  { key: "check_authorisations", title: "Check connections", plain: "Check which accounts are already connected", maxAttempts: 3, timeoutMs: 15_000 },
  { key: "request_authorisations", title: "Request connections", plain: "Ask you to connect any missing accounts", maxAttempts: 1, timeoutMs: 5_000 },
  { key: "create_repository", title: "Create GitHub repository", plain: "Create a private home for your code", provider: "github", maxAttempts: 5, timeoutMs: 30_000 },
  { key: "initialise_starter", title: "Add starter code", plain: "Add your starter website and project notes", provider: "github", maxAttempts: 5, timeoutMs: 60_000 },
  {
    key: "create_database",
    title: "Create Supabase project",
    plain: "Create your database",
    provider: "supabase",
    requiresApproval: true, // may count against free-project limits or incur charges
    when: (p) => p.features.database,
    maxAttempts: 5,
    timeoutMs: 60_000,
  },
  { key: "apply_migrations", title: "Apply database migrations", plain: "Set up your database tables and security rules", provider: "supabase", when: (p) => p.features.database, maxAttempts: 5, timeoutMs: 60_000 },
  { key: "create_hosting_project", title: "Create Vercel project", plain: "Create your hosting project", provider: "vercel", maxAttempts: 5, timeoutMs: 30_000 },
  { key: "configure_environment", title: "Configure environment variables", plain: "Securely connect your website to its services", provider: "vercel", maxAttempts: 5, timeoutMs: 30_000 },
  { key: "connect_repository_to_hosting", title: "Connect GitHub to Vercel", plain: "Make every code change publish automatically", provider: "vercel", maxAttempts: 5, timeoutMs: 30_000 },
  { key: "deploy", title: "Deploy website", plain: "Publish your website", provider: "vercel", maxAttempts: 3, timeoutMs: 30_000 },
  { key: "verify_website", title: "Verify website", plain: "Check your website is live", maxAttempts: 10, timeoutMs: 15_000 },
  { key: "configure_domain", title: "Configure domain", plain: "Connect your domain", provider: "vercel", requiresApproval: true, when: (p) => p.domainWorkflow !== "vercel_url", maxAttempts: 5, timeoutMs: 30_000 },
  { key: "configure_email", title: "Configure email", plain: "Set up email sending", provider: "resend", when: (p) => p.services.some((s) => s.provider === "resend" && s.necessity === "required"), maxAttempts: 5, timeoutMs: 30_000 },
  { key: "verify_authentication", title: "Verify sign-up and log-in", plain: "Check sign-up and log-in work", when: (p) => p.features.auth, maxAttempts: 5, timeoutMs: 30_000 },
  { key: "security_checks", title: "Run security checks", plain: "Check your security settings", maxAttempts: 3, timeoutMs: 30_000 },
  { key: "generate_documentation", title: "Generate project documentation", plain: "Write project notes for Claude", provider: "github", maxAttempts: 5, timeoutMs: 30_000 },
  { key: "complete", title: "Mark setup complete", plain: "All done", maxAttempts: 1, timeoutMs: 5_000, when: ALWAYS },
];

/** The ordered steps that apply to a plan. */
export function stepsForPlan(plan: SetupPlan): StepDefinition[] {
  return STEP_DEFINITIONS.filter((s) => (s.when ? s.when(plan) : true));
}

/** Exponential backoff with full jitter: base 5s, capped at 10 minutes. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const cap = 10 * 60_000;
  const exp = Math.min(cap, 5_000 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * exp);
}
