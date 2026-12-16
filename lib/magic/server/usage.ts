// Usage events (Stage 9). Counted, never billed by: Magic plans are flat
// monthly prices. Usage feeds the customer's billing page and the platform
// admin view, and is pruned after 400 days by a Supabase pg_cron job.

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import { startOfMonthUtc, totalUsage } from "../billing-rules";

const EVENT_RE = /^[a-z0-9_.:-]{1,100}$/;

/** Never throws: usage tracking must not break the operation it counts. */
export async function recordUsage(
  accountId: string,
  event: string,
  opts: { projectId?: string | null; quantity?: number } = {}
): Promise<void> {
  if (!EVENT_RE.test(event)) return;
  const quantity = Math.max(1, Math.min(1_000_000, Math.floor(opts.quantity ?? 1)));
  try {
    const { error } = await createAdminClient()
      .from("magic_usage_events")
      .insert({ account_id: accountId, project_id: opts.projectId ?? null, event, quantity });
    if (error) console.error("magic usage insert failed:", error.message);
  } catch (e) {
    console.error("magic usage failed:", e instanceof Error ? e.message : e);
  }
}

/**
 * This calendar month's usage for one account. `client` may be the session
 * client (RLS) or the service role; the query is filtered by account either way.
 */
export async function usageThisMonth(client: SupabaseClient, accountId: string, now: Date = new Date()) {
  const since = startOfMonthUtc(now);
  const { data } = await client
    .from("magic_usage_events")
    .select("event, quantity")
    .eq("account_id", accountId)
    .gte("created_at", since.toISOString())
    .order("created_at", { ascending: false })
    .limit(5000);
  const rows = (data ?? []) as { event: string; quantity: number }[];
  return { since: since.toISOString(), totals: totalUsage(rows), truncated: rows.length >= 5000 };
}
