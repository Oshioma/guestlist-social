// Platform support tooling (Stage 9). Platform admins only
// (magic_platform_admins). Every look at a customer's account and every
// support action is written to THAT account's activity log as actor "admin",
// so customers can see when support looked and what it did.
//
// Support never sees credentials: no query here selects magic_credentials,
// token columns or environment variable values.

import "server-only";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { getMagicPlan, effectivePlanId } from "../config/plans";
import { isMagicPlatformAdmin } from "./platform-admin";
import { MagicError, type Actor } from "./projects";
import { audit } from "./audit";
import { loadAccountPlan } from "./entitlements";
import { usageThisMonth } from "./usage";
import { resumeSetup } from "../workflow/engine";

async function assertPlatformAdmin(userId: string): Promise<void> {
  if (!(await isMagicPlatformAdmin(userId))) throw new MagicError("not_found", "Not found.");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const reasonSchema = z.string().trim().min(3, "Give a reason (at least 3 characters).").max(500);

export type SupportAccountRow = { id: string; name: string; plan_id: string; created_at: string; projects: number };

/** Find accounts by name, account id, or a website's name/slug/domain. Names only; no secrets. */
export async function searchAccounts(adminUserId: string, rawQuery: string): Promise<SupportAccountRow[]> {
  await assertPlatformAdmin(adminUserId);
  const q = rawQuery.trim().slice(0, 100);
  const admin = createAdminClient();
  const ids = new Set<string>();
  if (q) {
    if (UUID_RE.test(q)) ids.add(q.toLowerCase());
    // PostgREST "or" filters are comma-separated: strip characters that would break out of the pattern.
    const safe = q.replace(/[,()*%\\]/g, " ").trim();
    if (safe) {
      const [{ data: byName }, { data: byProject }] = await Promise.all([
        admin.from("magic_accounts").select("id").ilike("name", `%${safe}%`).limit(25),
        admin
          .from("magic_projects")
          .select("account_id")
          .or(`name.ilike.%${safe}%,slug.ilike.%${safe}%,primary_domain.ilike.%${safe}%`)
          .limit(25),
      ]);
      for (const r of byName ?? []) ids.add(r.id as string);
      for (const r of byProject ?? []) ids.add(r.account_id as string);
    }
  }
  let query = admin.from("magic_accounts").select("id, name, plan_id, created_at").order("created_at", { ascending: false }).limit(25);
  if (q) {
    if (!ids.size) return [];
    query = query.in("id", [...ids].slice(0, 50));
  }
  const { data: accounts } = await query;
  const list = (accounts ?? []) as Omit<SupportAccountRow, "projects">[];
  if (!list.length) return [];
  const { data: projects } = await admin.from("magic_projects").select("account_id").in("account_id", list.map((a) => a.id)).neq("status", "archived").limit(5000);
  const counts = new Map<string, number>();
  for (const p of projects ?? []) counts.set(p.account_id as string, (counts.get(p.account_id as string) ?? 0) + 1);
  return list.map((a) => ({ ...a, projects: counts.get(a.id) ?? 0 }));
}

export type SupportAccountView = {
  account: { id: string; name: string; plan_id: string; created_at: string };
  effectivePlan: string;
  subscription: {
    plan_id: string;
    status: string;
    current_period_end: string | null;
    cancel_at_period_end: boolean;
    has_stripe_customer: boolean;
    comp_plan_id: string | null;
    comp_until: string | null;
    comp_reason: string | null;
  } | null;
  members: { user_id: string; role: string; email: string | null; created_at: string }[];
  projects: { id: string; name: string; status: string; live_url: string | null; primary_domain: string | null; created_at: string }[];
  workflows: { id: string; project_id: string; status: string; current_step: string | null; last_error: string | null; created_at: string }[];
  activity: { action: string; actor_type: string; outcome: string; summary: string; created_at: string }[];
  usage: { event: string; total: number }[];
};

/** One account, for support. Logged in the account's activity as an admin view. */
export async function getAccountForSupport(adminUserId: string, accountId: string): Promise<SupportAccountView> {
  await assertPlatformAdmin(adminUserId);
  if (!UUID_RE.test(accountId)) throw new MagicError("not_found", "That account doesn't exist.");
  const admin = createAdminClient();
  const { data: account } = await admin.from("magic_accounts").select("id, name, plan_id, created_at").eq("id", accountId).maybeSingle<SupportAccountView["account"]>();
  if (!account) throw new MagicError("not_found", "That account doesn't exist.");

  const [{ data: sub }, { data: members }, { data: projects }, { data: workflows }, { data: activity }, usage] = await Promise.all([
    admin
      .from("magic_subscriptions")
      .select("plan_id, status, current_period_end, cancel_at_period_end, stripe_customer_id, comp_plan_id, comp_until, comp_reason")
      .eq("account_id", accountId)
      .maybeSingle(),
    admin.from("magic_memberships").select("user_id, role, created_at").eq("account_id", accountId).order("created_at").limit(50),
    admin
      .from("magic_projects")
      .select("id, name, status, live_url, primary_domain, created_at")
      .eq("account_id", accountId)
      .order("created_at", { ascending: false })
      .limit(100),
    admin
      .from("magic_workflows")
      .select("id, project_id, status, current_step, last_error, created_at")
      .eq("account_id", accountId)
      .order("created_at", { ascending: false })
      .limit(20),
    admin
      .from("magic_operation_logs")
      .select("action, actor_type, outcome, summary, created_at")
      .eq("account_id", accountId)
      .order("created_at", { ascending: false })
      .limit(30),
    usageThisMonth(admin, accountId),
  ]);

  const memberRows = (members ?? []) as { user_id: string; role: string; created_at: string }[];
  const withEmail = await Promise.all(
    memberRows.slice(0, 15).map(async (m) => {
      try {
        const { data } = await admin.auth.admin.getUserById(m.user_id);
        return { ...m, email: data.user?.email ?? null };
      } catch {
        return { ...m, email: null };
      }
    })
  );

  await audit({
    accountId,
    actorType: "admin",
    actorUserId: adminUserId,
    action: "support.viewed",
    summary: "Magic Setup support viewed this workspace",
  });

  const s = sub as (Omit<NonNullable<SupportAccountView["subscription"]>, "has_stripe_customer"> & { stripe_customer_id: string | null }) | null;
  return {
    account,
    effectivePlan: getMagicPlan(effectivePlanId(account.plan_id, s)).name,
    subscription: s
      ? {
          plan_id: s.plan_id,
          status: s.status,
          current_period_end: s.current_period_end,
          cancel_at_period_end: s.cancel_at_period_end,
          has_stripe_customer: Boolean(s.stripe_customer_id),
          comp_plan_id: s.comp_plan_id,
          comp_until: s.comp_until,
          comp_reason: s.comp_reason,
        }
      : null,
    members: withEmail,
    projects: (projects ?? []) as SupportAccountView["projects"],
    workflows: (workflows ?? []) as SupportAccountView["workflows"],
    activity: (activity ?? []) as SupportAccountView["activity"],
    usage: usage.totals.slice(0, 15),
  };
}

export const compSchema = z.object({
  planId: z.enum(["builder", "agency"]),
  until: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : null))
    .refine((v) => v === null || (!Number.isNaN(Date.parse(v)) && Date.parse(v) > Date.now()), "The end date must be in the future."),
  reason: reasonSchema,
});

/** Give an account a complimentary plan (optionally until a date). Never touches Stripe. */
export async function grantComp(adminUserId: string, accountId: string, input: z.input<typeof compSchema>): Promise<void> {
  await assertPlatformAdmin(adminUserId);
  const parsed = compSchema.safeParse(input);
  if (!parsed.success) throw new MagicError("validation", parsed.error.issues[0]?.message ?? "Check the form.");
  const admin = createAdminClient();
  const { data: account } = await admin.from("magic_accounts").select("id").eq("id", accountId).maybeSingle();
  if (!account) throw new MagicError("not_found", "That account doesn't exist.");
  const until = parsed.data.until ? new Date(parsed.data.until).toISOString() : null;
  const { error } = await admin.from("magic_subscriptions").upsert(
    { account_id: accountId, comp_plan_id: parsed.data.planId, comp_until: until, comp_reason: parsed.data.reason, comp_granted_by: adminUserId },
    { onConflict: "account_id" }
  );
  if (error) throw new MagicError("internal", "Couldn't save the complimentary plan.");
  await audit({
    accountId,
    actorType: "admin",
    actorUserId: adminUserId,
    action: "support.comp_granted",
    summary: `Support gave this workspace the ${getMagicPlan(parsed.data.planId).name} plan${until ? ` until ${until.slice(0, 10)}` : ""}`,
    details: { plan: parsed.data.planId, until, reason: parsed.data.reason },
  });
}

export async function revokeComp(adminUserId: string, accountId: string, reason: string): Promise<void> {
  await assertPlatformAdmin(adminUserId);
  const r = reasonSchema.safeParse(reason);
  if (!r.success) throw new MagicError("validation", r.error.issues[0]?.message ?? "Give a reason.");
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("magic_subscriptions")
    .update({ comp_plan_id: null, comp_until: null, comp_reason: null, comp_granted_by: null })
    .eq("account_id", accountId)
    .not("comp_plan_id", "is", null)
    .select("account_id");
  if (error) throw new MagicError("internal", "Couldn't remove the complimentary plan.");
  if (!data?.length) throw new MagicError("validation", "This workspace has no complimentary plan.");
  await audit({
    accountId,
    actorType: "admin",
    actorUserId: adminUserId,
    action: "support.comp_revoked",
    summary: "Support removed this workspace's complimentary plan. Existing websites keep working.",
    details: { reason: r.data },
  });
}

/**
 * Retry a failed setup step for a customer. The engine keeps acting for the
 * person who started the setup (their connected accounts, their approvals):
 * support only re-queues it. A step that needs approval asks the customer
 * again; support can't approve anything.
 */
export async function resumeWorkflowForCustomer(adminUserId: string, accountId: string, workflowId: string, reason: string): Promise<void> {
  await assertPlatformAdmin(adminUserId);
  const r = reasonSchema.safeParse(reason);
  if (!r.success) throw new MagicError("validation", r.error.issues[0]?.message ?? "Give a reason.");
  if (!UUID_RE.test(workflowId) || !UUID_RE.test(accountId)) throw new MagicError("not_found", "That setup doesn't exist.");
  const admin = createAdminClient();
  const { data: wf } = await admin
    .from("magic_workflows")
    .select("id, account_id, project_id, status, created_by")
    .eq("id", workflowId)
    .eq("account_id", accountId)
    .maybeSingle<{ id: string; account_id: string; project_id: string; status: string; created_by: string | null }>();
  if (!wf) throw new MagicError("not_found", "That setup doesn't exist.");
  if (wf.status !== "failed") throw new MagicError("validation", "Only a failed setup can be retried by support.");
  if (!wf.created_by) throw new MagicError("validation", "Nobody on the workspace owns this setup any more. Ask the customer to resume it.");
  const { data: m } = await admin
    .from("magic_memberships")
    .select("role")
    .eq("account_id", accountId)
    .eq("user_id", wf.created_by)
    .maybeSingle<{ role: string }>();
  if (!m || (m.role !== "owner" && m.role !== "admin")) throw new MagicError("validation", "The person who started this setup can no longer edit the workspace. Ask the customer to resume it.");

  const actor: Actor = { accountId, userId: wf.created_by, supabase: admin, plan: await loadAccountPlan(admin, accountId), canWrite: true, via: "system" };
  await resumeSetup(actor, workflowId);
  await audit({
    accountId,
    projectId: wf.project_id,
    actorType: "admin",
    actorUserId: adminUserId,
    action: "support.workflow_resumed",
    summary: "Support retried a failed setup step",
    details: { workflow_id: workflowId, reason: r.data },
  });
}
