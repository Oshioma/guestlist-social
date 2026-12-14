// Approvals: changes that need a person to say yes before anything runs.
//
// The rule: Claude (or the web app) can only *ask*. A request stores the
// exact parameters it will run with (`plan`), the person reviews exactly
// that on /magic/approvals/[id], and approving consumes the row atomically
// (pending → consumed, not expired) so it can run once and only once.
// Only a signed-in person with edit rights can approve; a Claude connection
// never can, even with write access.
//
// magic_approvals is service-role written; every query is scoped by account.

import "server-only";
import { createHash } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { MagicError, getProject, type Actor } from "./projects";
import { audit } from "./audit";

export type ApprovalAction =
  | "supabase.create_database"
  | "supabase.apply_migration"
  | "vercel.buy_domain"
  | "vercel.set_production"
  | "supabase.restore_project"
  | "vercel.prepare_dns_zone"
  | "vercel.replace_dns_record"
  | "vercel.set_redirects"
  | "supabase.restore_pitr";

/** Actions where only the newest pending request per website counts. */
const SINGLE_SHOT: readonly string[] = [
  "supabase.create_database",
  "vercel.buy_domain",
  "vercel.set_production",
  "supabase.restore_project",
  "vercel.prepare_dns_zone",
  "vercel.replace_dns_record",
  "vercel.set_redirects",
  "supabase.restore_pitr",
];

export type ApprovalRow = {
  id: string;
  account_id: string;
  project_id: string | null;
  action: ApprovalAction | string;
  risk: "low" | "medium" | "high";
  summary: string;
  plan: Record<string, unknown>;
  status: "pending" | "approved" | "rejected" | "expired" | "consumed";
  requested_via: "web" | "claude" | "system";
  decided_by: string | null;
  decided_at: string | null;
  expires_at: string;
  created_at: string;
  executed_at: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
};

const COLUMNS = "id, account_id, project_id, action, risk, summary, plan, status, requested_via, decided_by, decided_at, expires_at, created_at, executed_at, result, error";
const MAX_PENDING_PER_ACCOUNT = 25;

export function planFingerprint(plan: Record<string, unknown>): string {
  const stable = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(JSON.stringify(stable(plan))).digest("hex");
}

export function approvalUrl(origin: string, id: string): string {
  return `${origin}/magic/approvals/${id}`;
}

export function isExpired(row: Pick<ApprovalRow, "expires_at">, now = Date.now()): boolean {
  return new Date(row.expires_at).getTime() <= now;
}

/** Ask for approval. Re-asking for the identical plan returns the existing pending request. */
export async function requestApproval(
  actor: Actor,
  input: { projectId: string; action: ApprovalAction; risk: ApprovalRow["risk"]; summary: string; plan: Record<string, unknown> }
): Promise<{ approval: ApprovalRow; reused: boolean }> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  await getProject(actor, input.projectId);
  const admin = createAdminClient();
  const fingerprint = planFingerprint(input.plan);
  const plan = { ...input.plan, fingerprint };
  const nowIso = new Date().toISOString();

  const { data: pending } = await admin
    .from("magic_approvals")
    .select(COLUMNS)
    .eq("account_id", actor.accountId)
    .eq("project_id", input.projectId)
    .eq("action", input.action)
    .eq("status", "pending")
    .gt("expires_at", nowIso);
  const same = (pending ?? []).find((r) => (r.plan as Record<string, unknown>)?.fingerprint === fingerprint);
  if (same) return { approval: same as ApprovalRow, reused: true };
  // A newer request for the same single-shot action replaces an older one.
  if (SINGLE_SHOT.includes(input.action) && pending?.length) {
    await admin.from("magic_approvals").update({ status: "expired" }).in("id", pending.map((r) => r.id)).eq("account_id", actor.accountId).eq("status", "pending");
  }

  const { count } = await admin
    .from("magic_approvals")
    .select("id", { count: "exact", head: true })
    .eq("account_id", actor.accountId)
    .eq("status", "pending")
    .gt("expires_at", nowIso);
  if ((count ?? 0) >= MAX_PENDING_PER_ACCOUNT) {
    throw new MagicError("limit_reached", "There are too many changes waiting for approval. Approve or reject some on the dashboard first.");
  }

  const { data, error } = await admin
    .from("magic_approvals")
    .insert({
      account_id: actor.accountId,
      project_id: input.projectId,
      action: input.action,
      risk: input.risk,
      summary: input.summary.slice(0, 300),
      plan,
      requested_via: actor.via === "claude" ? "claude" : actor.via === "system" ? "system" : "web",
    })
    .select(COLUMNS)
    .single();
  if (error || !data) throw new MagicError("internal", "Couldn't save the approval request.");
  await audit({
    accountId: actor.accountId,
    projectId: input.projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "approval.requested",
    summary: `Asked for approval: ${input.summary.slice(0, 200)}`,
    details: { approval_id: data.id, action: input.action, risk: input.risk },
  });
  return { approval: data as ApprovalRow, reused: false };
}

export async function getApproval(actor: Actor, id: string): Promise<ApprovalRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new MagicError("not_found", "That approval request doesn't exist.");
  const { data } = await createAdminClient().from("magic_approvals").select(COLUMNS).eq("id", id).eq("account_id", actor.accountId).maybeSingle();
  if (!data) throw new MagicError("not_found", "That approval request doesn't exist.");
  return data as ApprovalRow;
}

export async function listApprovals(actor: Actor, opts: { projectId?: string; status?: ApprovalRow["status"]; limit?: number } = {}): Promise<ApprovalRow[]> {
  let q = createAdminClient().from("magic_approvals").select(COLUMNS).eq("account_id", actor.accountId);
  if (opts.projectId) q = q.eq("project_id", opts.projectId);
  if (opts.status) q = q.eq("status", opts.status);
  const { data } = await q.order("created_at", { ascending: false }).limit(opts.limit ?? 20);
  return (data ?? []) as ApprovalRow[];
}

function assertCanDecide(actor: Actor) {
  if (actor.via !== "user") throw new MagicError("forbidden", "Only a person signed in to Magic Setup can approve changes. Claude can ask, but can't approve.");
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not approve changes.");
}

/**
 * Approve: atomically take a pending, unexpired request. Returns null if it
 * was already decided, expired, or taken by a concurrent click. The caller
 * then runs exactly `row.plan` and records the outcome with finishApproval.
 */
export async function consumeApproval(actor: Actor, id: string, fingerprint: string): Promise<ApprovalRow | null> {
  assertCanDecide(actor);
  const current = await getApproval(actor, id);
  // The person approved what they saw: refuse if the stored plan differs from the page they reviewed.
  if ((current.plan as Record<string, unknown>).fingerprint !== fingerprint) {
    throw new MagicError("validation", "This request changed since you opened it. Reload the page and review it again.");
  }
  const now = new Date().toISOString();
  const { data } = await createAdminClient()
    .from("magic_approvals")
    .update({ status: "consumed", decided_by: actor.userId, decided_at: now })
    .eq("id", id)
    .eq("account_id", actor.accountId)
    .eq("status", "pending")
    .gt("expires_at", now)
    .select(COLUMNS)
    .maybeSingle();
  if (!data) return null;
  await audit({
    accountId: actor.accountId,
    projectId: data.project_id ?? undefined,
    actorType: "user",
    actorUserId: actor.userId,
    action: "approval.approved",
    summary: `Approved: ${String(data.summary).slice(0, 200)}`,
    details: { approval_id: id, action: data.action },
  });
  return data as ApprovalRow;
}

export async function finishApproval(actor: Actor, id: string, outcome: { result?: Record<string, unknown>; error?: string }): Promise<void> {
  await createAdminClient()
    .from("magic_approvals")
    .update({ executed_at: new Date().toISOString(), result: outcome.result ?? null, error: outcome.error ? outcome.error.slice(0, 1000) : null })
    .eq("id", id)
    .eq("account_id", actor.accountId);
}

export async function rejectApproval(actor: Actor, id: string): Promise<boolean> {
  assertCanDecide(actor);
  const { data } = await createAdminClient()
    .from("magic_approvals")
    .update({ status: "rejected", decided_by: actor.userId, decided_at: new Date().toISOString() })
    .eq("id", id)
    .eq("account_id", actor.accountId)
    .eq("status", "pending")
    .select("id, project_id, summary")
    .maybeSingle();
  if (!data) return false;
  await audit({
    accountId: actor.accountId,
    projectId: data.project_id ?? undefined,
    actorType: "user",
    actorUserId: actor.userId,
    action: "approval.rejected",
    summary: `Rejected: ${String(data.summary).slice(0, 200)}`,
    details: { approval_id: id },
  });
  return true;
}
