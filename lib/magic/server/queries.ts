// Read models for Magic pages. Everything goes through the caller's RLS-scoped
// session client and is additionally filtered by account_id. Never the
// service role, so a bug here cannot widen what a customer sees.

import "server-only";
import type { MagicContext } from "./context";

export type ConnectionRow = {
  id: string;
  provider: string;
  status: string;
  external_account_name: string | null;
  scopes: string[];
  connected_at: string | null;
  last_verified_at: string | null;
  last_error: string | null;
};

export type ActivityRow = {
  id: number;
  project_id: string | null;
  actor_type: string;
  action: string;
  outcome: string;
  summary: string;
  created_at: string;
};

export async function getConnections(ctx: MagicContext): Promise<ConnectionRow[]> {
  const { data } = await ctx.supabase
    .from("magic_provider_connections")
    .select("id, provider, status, external_account_name, scopes, connected_at, last_verified_at, last_error")
    .eq("account_id", ctx.accountId);
  return (data ?? []) as ConnectionRow[];
}

export async function getRecentActivity(ctx: MagicContext, opts: { projectId?: string; limit?: number } = {}): Promise<ActivityRow[]> {
  let q = ctx.supabase
    .from("magic_operation_logs")
    .select("id, project_id, actor_type, action, outcome, summary, created_at")
    .eq("account_id", ctx.accountId)
    .order("created_at", { ascending: false })
    .limit(opts.limit ?? 20);
  if (opts.projectId) q = q.eq("project_id", opts.projectId);
  const { data } = await q;
  return (data ?? []) as ActivityRow[];
}

export async function getOpenFindings(ctx: MagicContext, projectId?: string) {
  let q = ctx.supabase
    .from("magic_security_findings")
    .select("id, project_id, code, severity, title, description, status, detected_at")
    .eq("account_id", ctx.accountId)
    .eq("status", "open")
    .order("detected_at", { ascending: false });
  if (projectId) q = q.eq("project_id", projectId);
  const { data } = await q;
  return data ?? [];
}

export async function getPendingApprovals(ctx: MagicContext) {
  const { data } = await ctx.supabase
    .from("magic_approvals")
    .select("id, project_id, action, risk, summary, expires_at")
    .eq("account_id", ctx.accountId)
    .eq("status", "pending")
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false });
  return data ?? [];
}

/** Generic per-project table read for the project tabs. */
export async function getProjectRows<T>(
  ctx: MagicContext,
  table:
    | "magic_provider_resources"
    | "magic_environment_variables"
    | "magic_deployments"
    | "magic_domains"
    | "magic_email_configurations"
    | "magic_health_checks"
    | "magic_security_findings"
    | "magic_backups"
    | "magic_workflows",
  projectId: string,
  columns: string,
  order: { column: string; ascending?: boolean } = { column: "created_at", ascending: false },
  limit = 50
): Promise<T[]> {
  const { data } = await ctx.supabase
    .from(table)
    .select(columns)
    .eq("account_id", ctx.accountId)
    .eq("project_id", projectId)
    .order(order.column, { ascending: order.ascending ?? false })
    .limit(limit);
  return (data ?? []) as T[];
}
