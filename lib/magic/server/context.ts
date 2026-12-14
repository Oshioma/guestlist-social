// Who is viewing Magic, and which Magic account do they act in?
//
// Every Magic page and server action goes through requireMagicContext(). It
//   1. authenticates via the Supabase session (cookie) client,
//   2. ensures the user has a Magic account (idempotent bootstrap),
//   3. returns the RLS-scoped session client for reads.
// The service-role client is used only for the bootstrap RPC and audit writes,
// always keyed to the authenticated user's id, never to a client-supplied id.

import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getMagicPlan, effectivePlanId, type MagicPlan, type SubscriptionLike } from "../config/plans";
import { SUBSCRIPTION_PLAN_COLUMNS } from "./entitlements";

export type MagicRole = "owner" | "admin" | "member";

export type MagicContext = {
  user: User;
  accountId: string;
  accountName: string;
  role: MagicRole;
  plan: MagicPlan;
  canWrite: boolean;
  mode: "simple" | "advanced";
  supabase: SupabaseClient;
};

export class MagicNotReadyError extends Error {}

export const MAGIC_MODE_COOKIE = "magic_mode";

/** The signed-in user, or null. Never throws. */
export const getMagicUser = cache(async (): Promise<User | null> => {
  try {
    const supabase = await createClient();
    const { data } = await supabase.auth.getUser();
    return data.user ?? null;
  } catch {
    return null;
  }
});

function displayName(user: User): string {
  const full = (user.user_metadata?.full_name as string | undefined)?.trim();
  const first = full?.split(/\s+/)[0];
  return first ? `${first}'s workspace` : "My workspace";
}

const loadContext = cache(async (): Promise<MagicContext | null> => {
  const user = await getMagicUser();
  if (!user) return null;

  const admin = createAdminClient();
  const { data: accountId, error } = await admin.rpc("magic_ensure_account", {
    p_user: user.id,
    p_name: displayName(user),
  });
  if (error || typeof accountId !== "string") {
    console.error("magic_ensure_account failed:", error?.message);
    throw new MagicNotReadyError("Magic Setup's database isn't ready yet.");
  }

  const supabase = await createClient();
  const [{ data: membership }, { data: account }, { data: sub }] = await Promise.all([
    supabase
      .from("magic_memberships")
      .select("role")
      .eq("account_id", accountId)
      .eq("user_id", user.id)
      .maybeSingle<{ role: MagicRole }>(),
    supabase.from("magic_accounts").select("name, plan_id").eq("id", accountId).maybeSingle<{ name: string; plan_id: string }>(),
    supabase.from("magic_subscriptions").select(SUBSCRIPTION_PLAN_COLUMNS).eq("account_id", accountId).maybeSingle<SubscriptionLike & object>(),
  ]);
  if (!membership || !account) throw new MagicNotReadyError("Your Magic account couldn't be loaded.");

  const planId = effectivePlanId(account.plan_id, sub);
  const mode = (await cookies()).get(MAGIC_MODE_COOKIE)?.value === "advanced" ? "advanced" : "simple";

  return {
    user,
    accountId,
    accountName: account.name,
    role: membership.role,
    plan: getMagicPlan(planId),
    canWrite: membership.role === "owner" || membership.role === "admin",
    mode,
    supabase,
  };
});

/**
 * For pages: redirect to sign-in when signed out; to /magic/unavailable when
 * the Magic schema isn't deployed. `path` is where to return after sign-in.
 */
export async function requireMagicContext(path = "/magic/dashboard"): Promise<MagicContext> {
  let ctx: MagicContext | null;
  try {
    ctx = await loadContext();
  } catch (e) {
    if (e instanceof MagicNotReadyError) redirect("/magic/unavailable");
    throw e;
  }
  if (!ctx) redirect(`/magic/sign-in?next=${encodeURIComponent(path)}`);
  return ctx;
}

/** For server actions: returns null instead of redirecting. */
export async function getMagicContextForAction(): Promise<MagicContext | null> {
  try {
    return await loadContext();
  } catch {
    return null;
  }
}

/** Platform-operator check for /magic/admin. Fails closed. */
export async function isMagicPlatformAdmin(userId: string): Promise<boolean> {
  try {
    const admin = createAdminClient();
    const { data } = await admin.from("magic_platform_admins").select("user_id").eq("user_id", userId).maybeSingle();
    return !!data;
  } catch {
    return false;
  }
}
