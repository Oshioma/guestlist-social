// Turn a validated MCP access token into the Actor the service layer expects.
//
// The token says (user, account, scope); membership and plan are re-read on
// every request, so removing someone from a workspace or downgrading their
// role takes effect immediately, without waiting for the token to expire.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getMagicPlan, effectivePlanId, type SubscriptionLike } from "../config/plans";
import { SUBSCRIPTION_PLAN_COLUMNS } from "../server/entitlements";
import { hasScope } from "./oauth";
import type { ValidatedToken } from "./store";
import type { McpContext } from "./tools";

export async function loadMcpContext(token: ValidatedToken, origin: string): Promise<McpContext | null> {
  const admin = createAdminClient();
  const [{ data: membership }, { data: account }, { data: sub }] = await Promise.all([
    admin
      .from("magic_memberships")
      .select("role")
      .eq("account_id", token.accountId)
      .eq("user_id", token.userId)
      .maybeSingle<{ role: "owner" | "admin" | "member" }>(),
    admin.from("magic_accounts").select("plan_id").eq("id", token.accountId).maybeSingle<{ plan_id: string }>(),
    admin
      .from("magic_subscriptions")
      .select(SUBSCRIPTION_PLAN_COLUMNS)
      .eq("account_id", token.accountId)
      .maybeSingle<SubscriptionLike & object>(),
  ]);
  if (!membership || !account) return null;
  const planId = effectivePlanId(account.plan_id, sub);
  const roleCanWrite = membership.role === "owner" || membership.role === "admin";
  return {
    origin,
    actor: {
      accountId: token.accountId,
      userId: token.userId,
      // Service role: every service function filters by accountId (see projects.ts).
      supabase: admin,
      plan: getMagicPlan(planId),
      canWrite: roleCanWrite && hasScope(token.scope, "magic:write"),
      via: "claude",
    },
  };
}

/** Effective scope: the token's scope, capped by the user's current role. */
export function effectiveScope(tokenScope: string, ctx: McpContext): string {
  return ctx.actor.canWrite ? tokenScope : tokenScope.split(" ").filter((s) => s !== "magic:write").join(" ");
}
