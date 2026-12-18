// Pure decision rules for the workflow engine: what a step's result means for
// the step and the workflow, when to look again, and when to give up.
// No I/O, so it's unit-tested directly.

import type { StepKey } from "./definition";

export type WaitKind = "awaiting_authorisation" | "awaiting_approval" | "awaiting_external_verification";

export type StepOutcome =
  | { kind: "completed"; output?: Record<string, unknown>; note?: string }
  | { kind: "skipped"; output?: Record<string, unknown>; note: string; notAvailableYet?: boolean }
  | { kind: "waiting"; wait: WaitKind; note: string; output?: Record<string, unknown>; pace?: WaitPace };

/** "dns": public DNS changes can take hours, so look less often and wait up to 3 days. */
export type WaitPace = "default" | "dns";

export type StepStatus =
  | "pending"
  | "skipped"
  | "awaiting_authorisation"
  | "awaiting_approval"
  | "queued"
  | "running"
  | "retrying"
  | "awaiting_external_verification"
  | "failed"
  | "completed"
  | "cancelled";

/** How long to wait before looking again: quick at first, then slower. */
export function recheckDelayMs(wait: WaitKind, waitingForMs: number, pace: WaitPace = "default"): number {
  if (pace === "dns") return waitingForMs < 15 * 60_000 ? 60_000 : waitingForMs < 6 * 3600_000 ? 5 * 60_000 : 15 * 60_000;
  if (wait === "awaiting_external_verification") return waitingForMs < 5 * 60_000 ? 15_000 : 60_000;
  if (wait === "awaiting_approval") return waitingForMs < 15 * 60_000 ? 20_000 : 5 * 60_000;
  return waitingForMs < 15 * 60_000 ? 30_000 : 5 * 60_000;
}

/** Give up waiting after this long (the person can press Resume later). */
export function maxWaitMs(wait: WaitKind, pace: WaitPace = "default"): number {
  if (pace === "dns") return 3 * 24 * 3600_000;
  if (wait === "awaiting_external_verification") return 45 * 60_000;
  if (wait === "awaiting_approval") return 25 * 3600_000; // approvals expire after 24 h
  return 3 * 24 * 3600_000;
}

export const DNS_TIMEOUT_COPY = "Your domain's DNS records still weren't right after 3 days, so setup paused. Check the records on the Domains page, then press Resume.";

export const WAIT_TIMEOUT_COPY: Record<WaitKind, string> = {
  awaiting_authorisation: "Setup paused because an account still isn't connected. Connect it, then press Resume.",
  awaiting_approval: "Setup paused because the request wasn't approved in time. Press Resume to ask again.",
  awaiting_external_verification: "This took much longer than expected, so setup paused. Press Resume to check again.",
};

export type FailureKind = "retry" | "needs_person";

/**
 * Decide retry vs. stop. Errors the person must act on (validation, missing
 * permission, plan limits, not found) stop the workflow with their message;
 * temporary ones (provider down, rate limited, unexpected) are retried with
 * backoff until the step's attempts run out.
 */
export function classifyFailure(e: { name?: string; code?: string; kind?: string } | null | undefined): FailureKind {
  if (!e) return "retry";
  const code = e.code;
  if (code === "validation" || code === "forbidden" || code === "limit_reached" || code === "not_found") return "needs_person";
  const kind = e.kind;
  if (kind === "validation" || kind === "forbidden" || kind === "quota" || kind === "unauthorised" || kind === "not_found" || kind === "conflict") return "needs_person";
  return "retry";
}

/**
 * How long to wait before retrying a failed step: the engine's backoff, at
 * least `floorMs`, and never sooner than the provider asked (Retry-After on a
 * rate limit), capped at 15 minutes so a bad header can't park a setup.
 */
export function retryDelayMs(backoff: number, floorMs: number, e: { retryAfterMs?: unknown } | null | undefined): number {
  const asked = typeof e?.retryAfterMs === "number" && Number.isFinite(e.retryAfterMs) ? e.retryAfterMs : 0;
  return Math.min(Math.max(backoff, floorMs, asked), 15 * 60_000);
}

/** The workflow's status while a given step is in a given state. */
export function workflowStatusFor(step: StepStatus): "running" | "retrying" | "failed" | WaitKind | "queued" {
  switch (step) {
    case "awaiting_authorisation":
    case "awaiting_approval":
    case "awaiting_external_verification":
    case "failed":
    case "retrying":
      return step;
    case "running":
      return "running";
    default:
      return "queued";
  }
}

/** Final status once every step has finished. */
export function finalStatus(steps: { status: StepStatus; output?: Record<string, unknown> | null }[]): "completed" | "partially_complete" {
  return steps.some((s) => s.status === "skipped" && s.output && (s.output as { notAvailableYet?: boolean }).notAvailableYet) ? "partially_complete" : "completed";
}

/** Steps that can be skipped over on resume without redoing them. */
export function isFinished(status: StepStatus): boolean {
  return status === "completed" || status === "skipped";
}

export const PROVIDER_STEPS: Partial<Record<StepKey, string>> = {
  create_repository: "github",
  initialise_starter: "github",
  create_database: "supabase",
  apply_migrations: "supabase",
  create_hosting_project: "vercel",
  configure_environment: "vercel",
  connect_repository_to_hosting: "vercel",
  deploy: "vercel",
};
