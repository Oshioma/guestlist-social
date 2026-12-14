// Costs (Stage 8b): what each provider actually reports for this website.
//
//   Vercel     this month's charges from /v1/billing/charges, filtered to the
//              website's project (needs an Owner or Billing role on the team;
//              otherwise "not shared").
//   Supabase   the organization's plan name (Supabase has no cost API).
//   Domain     what Magic paid when it bought the domain, its renewal price
//              and date (from Vercel's registrar).
//   Resend /   no cost API: a link to their billing page.
//   GitHub
//
// No figure is ever estimated.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { vercelRequest, VercelApiError } from "../providers/vercel/api";
import { parsePrice } from "../providers/vercel/domains";
import { formatMoney, monthToDate, parseFocusCharges, summariseCharges, type CostItem } from "../costs";
import { databaseAccess, organizationPlan } from "./supabase";
import { hostingTarget } from "./vercel";
import { getProject, type Actor } from "./projects";
import { safeErrorMessage } from "../redact";

export type CostsOverview = { period: { from: string; to: string }; items: CostItem[]; knownTotal: { amount: number; currency: string } | null; caveats: string[] };

async function vercelCosts(actor: Actor, projectId: string, period: { from: string; to: string }): Promise<CostItem> {
  const base = { provider: "vercel" as const, label: "Hosting (Vercel)", link: "https://vercel.com/dashboard/usage" };
  const t = await hostingTarget(actor, projectId).catch(() => null);
  if (!t) return { ...base, kind: "none", amount: null, currency: null, detail: "The website isn't on Vercel yet." };
  try {
    const { data } = await vercelRequest<unknown>(t.token, "GET", `/v1/billing/charges?from=${encodeURIComponent(period.from)}&to=${encodeURIComponent(period.to)}`, { teamId: t.teamId, timeoutMs: 20_000 });
    const s = summariseCharges(parseFocusCharges(data), t.vercelProjectId);
    const services = s.byService.map((x) => `${x.service} ${formatMoney(x.amount, s.currency)}`).join(", ");
    return {
      ...base,
      kind: "known",
      amount: s.project,
      currency: s.currency,
      detail: `This month so far for this website${services ? `: ${services}` : ""}. The whole Vercel account: ${formatMoney(s.account, s.currency)} (includes the plan fee and other projects).`,
    };
  } catch (e) {
    if (e instanceof VercelApiError && (e.status === 403 || e.status === 401)) {
      return { ...base, kind: "none", amount: null, currency: null, detail: "Vercel only shares billing with a team Owner or Billing member. See usage in Vercel's dashboard." };
    }
    if (e instanceof VercelApiError && e.status === 404) return { ...base, kind: "none", amount: null, currency: null, detail: "Vercel doesn't report charges for this account (Hobby accounts are free)." };
    return { ...base, kind: "none", amount: null, currency: null, detail: `Vercel's billing didn't answer: ${safeErrorMessage(e)}`.slice(0, 200) };
  }
}

async function supabaseCosts(actor: Actor, projectId: string): Promise<CostItem> {
  const db = await databaseAccess(actor, projectId).catch(() => null);
  if (!db) return { provider: "supabase", label: "Database (Supabase)", kind: "none", amount: null, currency: null, detail: "No database.", link: null };
  const plan = await organizationPlan(db.token, db.organizationSlug);
  const link = db.organizationSlug ? `https://supabase.com/dashboard/org/${encodeURIComponent(db.organizationSlug)}/billing` : "https://supabase.com/dashboard/org/_/billing";
  return {
    provider: "supabase",
    label: "Database (Supabase)",
    kind: plan ? "plan" : "none",
    amount: null,
    currency: null,
    detail: plan
      ? `The organization is on Supabase's ${plan[0].toUpperCase()}${plan.slice(1)} plan. Supabase doesn't share costs through its API; usage and invoices are on its billing page.${plan === "free" ? " Free projects pause after a week without activity." : ""}`
      : "Couldn't read the organization's plan. Usage and invoices are on Supabase's billing page.",
    link,
  };
}

async function domainCosts(actor: Actor, projectId: string): Promise<CostItem[]> {
  const { data } = await createAdminClient()
    .from("magic_domain_orders")
    .select("domain, price, years, status, created_at")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("status", "completed")
    .order("created_at", { ascending: false })
    .limit(3);
  const orders = (data ?? []) as { domain: string; price: number | string; years: number; created_at: string }[];
  if (!orders.length) return [];
  const t = await hostingTarget(actor, projectId).catch(() => null);
  return Promise.all(
    orders.map(async (o): Promise<CostItem> => {
      let renewal = "";
      if (t) {
        const [price, info] = await Promise.all([
          vercelRequest<unknown>(t.token, "GET", `/v1/registrar/domains/${encodeURIComponent(o.domain)}/price`, { teamId: t.teamId }).catch(() => null),
          vercelRequest<{ domain?: { expiresAt?: number | null; renew?: boolean } }>(t.token, "GET", `/v5/domains/${encodeURIComponent(o.domain)}`, { teamId: t.teamId, allow: [404] }).catch(() => null),
        ]);
        const r = price ? parsePrice(price.data).renewal : null;
        const exp = info?.data?.domain?.expiresAt;
        const auto = info?.data?.domain?.renew;
        if (r != null) renewal += ` Renews at ${formatMoney(r)}/year`;
        if (exp) renewal += `${r != null ? "" : " Renews"} on ${new Date(exp).toISOString().slice(0, 10)}`;
        if (auto === false) renewal += " (auto-renew is OFF: it will expire unless renewed)";
        if (renewal) renewal += ".";
      }
      return {
        provider: "domain",
        label: `Domain ${o.domain}`,
        kind: "known",
        amount: Number(o.price),
        currency: "USD",
        detail: `Bought ${o.created_at.slice(0, 10)} for ${o.years} year${o.years === 1 ? "" : "s"}.${renewal}`,
        link: "https://vercel.com/dashboard/domains",
      };
    })
  );
}

export async function getCosts(actor: Actor, projectId: string): Promise<CostsOverview> {
  await getProject(actor, projectId);
  const period = monthToDate();
  const [vercel, supabase, domains] = await Promise.all([vercelCosts(actor, projectId, period), supabaseCosts(actor, projectId), domainCosts(actor, projectId)]);
  const { data: email } = await createAdminClient().from("magic_email_configurations").select("id").eq("account_id", actor.accountId).eq("project_id", projectId).limit(1).maybeSingle();
  const items: CostItem[] = [
    vercel,
    supabase,
    ...domains,
    ...(email ? [{ provider: "resend" as const, label: "Email (Resend)", kind: "none" as const, amount: null, currency: null, detail: "Resend doesn't share costs through its API. Its free plan covers 3,000 emails a month; see usage on its billing page.", link: "https://resend.com/settings/billing" }] : []),
    { provider: "github", label: "Code (GitHub)", kind: "none", amount: null, currency: null, detail: "Repositories are free on GitHub's free plan; paid seats and Actions minutes are on GitHub's billing page.", link: "https://github.com/settings/billing" },
  ];
  // Only this month's running charges are summed (a domain purchase is a one-off, shown on its own).
  const known = vercel.kind === "known" && vercel.amount != null ? { amount: vercel.amount, currency: vercel.currency ?? "USD" } : null;
  return {
    period,
    items,
    knownTotal: known,
    caveats: [
      "Only figures a provider reports are shown; Magic never estimates a bill.",
      "Plan fees are charged by each provider to your own account, not by Magic Setup.",
    ],
  };
}
