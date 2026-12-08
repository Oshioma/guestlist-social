// Append-only audit log for every Magic operation (web, Claude/MCP, system,
// admin). Details are redacted before they reach the database; the
// customer-visible activity page reads these rows through RLS.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { redact, redactString } from "../redact";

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
  } catch (e) {
    console.error("magic audit failed:", e instanceof Error ? e.message : e);
  }
}
