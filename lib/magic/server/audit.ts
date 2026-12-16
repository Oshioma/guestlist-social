// Append-only audit log for every Magic operation (web, Claude/MCP, system,
// admin). Details are redacted before they reach the database; the
// customer-visible activity page reads these rows through RLS.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { redact, redactString } from "../redact";
import { recordUsage } from "./usage";

export type AuditEntry = {
  accountId: string;
  projectId?: string | null;
  actorType: "user" | "claude" | "system" | "admin";
  actorUserId?: string | null;
  action: string;
  outcome?: "success" | "failure" | "denied" | "pending";
  summary: string;
  details?: Record<string, unknown>;
};

// Successful audited actions that also count as usage (Stage 9). Keeping the
// mapping here means every path (web, Claude, workflow) is counted the same.
const USAGE_FOR_ACTION: Record<string, string> = {
  "project.onboarding_started": "project.created",
  "workflow.started": "workflow.started",
  "vercel.deploy_started": "deploy.triggered",
  "maintenance.repair": "repair.run",
  "backup.config_snapshot": "snapshot.created",
  "security.audit": "security.audit",
};

export function usageEventFor(action: string, outcome: AuditEntry["outcome"] = "success"): string | null {
  if (outcome !== "success") return null;
  if (action.startsWith("mcp.")) return `mcp:${action.slice(4)}`.slice(0, 100);
  return USAGE_FOR_ACTION[action] ?? null;
}

/** Never throws: an audit failure is logged but must not break the operation. */
export async function audit(entry: AuditEntry): Promise<void> {
  try {
    const admin = createAdminClient();
    const { error } = await admin.from("magic_operation_logs").insert({
      account_id: entry.accountId,
      project_id: entry.projectId ?? null,
      actor_type: entry.actorType,
      actor_user_id: entry.actorUserId ?? null,
      action: entry.action,
      outcome: entry.outcome ?? "success",
      summary: redactString(entry.summary).slice(0, 500),
      details: redact(entry.details ?? {}),
    });
    if (error) console.error("magic audit insert failed:", error.message);
    const usage = entry.actorType === "admin" ? null : usageEventFor(entry.action, entry.outcome);
    if (usage) await recordUsage(entry.accountId, usage, { projectId: entry.projectId ?? null });
  } catch (e) {
    console.error("magic audit failed:", e instanceof Error ? e.message : e);
  }
}
