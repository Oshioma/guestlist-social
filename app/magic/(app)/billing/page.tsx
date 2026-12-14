import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { MAGIC_PLANS, formatPlanPrice, FEATURE_LABELS, type MagicFeature } from "@/lib/magic/config/plans";
import { billingLive } from "@/lib/magic/server/entitlements";
import { usageThisMonth } from "@/lib/magic/server/usage";
import { overLimit, usageLabel, isEntitled } from "@/lib/magic/billing-rules";
import { formatDate } from "../../_components/status";
import { BillingButton } from "./BillingButtons";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Plan and billing" };

type SubView = {
  plan_id: string;
  status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  comp_plan_id: string | null;
  comp_until: string | null;
};

const STATUS_COPY: Record<string, { label: string; tone: string }> = {
  active: { label: "Active", tone: "ok" },
  trialing: { label: "Trial", tone: "ok" },
  past_due: { label: "Payment overdue", tone: "warn" },
  canceled: { label: "Ended", tone: "" },
  incomplete: { label: "Awaiting payment", tone: "warn" },
};

const PAID_FEATURES: MagicFeature[] = ["advanced_diagnostics", "magic_fix", "monitoring", "backups", "project_memory"];

export default async function BillingPage({ searchParams }: { searchParams: Promise<{ checkout?: string }> }) {
  const ctx = await requireMagicContext("/magic/billing");
  const sp = await searchParams;
  const live = billingLive();
  const isOwner = ctx.role === "owner";

  // RLS-scoped (session client): this account's rows only.
  const [{ count }, { data: subRow }, usage] = await Promise.all([
    ctx.supabase.from("magic_projects").select("id", { count: "exact", head: true }).eq("account_id", ctx.accountId).neq("status", "archived"),
    ctx.supabase
      .from("magic_subscriptions")
      .select("plan_id, status, stripe_customer_id, stripe_subscription_id, current_period_end, cancel_at_period_end, comp_plan_id, comp_until")
      .eq("account_id", ctx.accountId)
      .maybeSingle<SubView>(),
    usageThisMonth(ctx.supabase, ctx.accountId),
  ]);
  const sub = subRow ?? null;
  const projects = count ?? 0;
  const limit = overLimit(projects, ctx.plan.id);
  const paying = Boolean(sub?.stripe_subscription_id && isEntitled(sub.status) && sub.plan_id !== "free");
  const compActive = Boolean(sub?.comp_plan_id && (!sub.comp_until || new Date(sub.comp_until).getTime() > Date.now()));
  const status = sub?.stripe_subscription_id ? STATUS_COPY[sub.status] ?? { label: sub.status, tone: "" } : null;

  return (
    <>
      <div className="mg-page-head">
        <div>
          <h1>Plan and billing</h1>
          <p>
            You&apos;re on the <strong>{ctx.plan.name}</strong> plan · {projects} of {ctx.plan.maxProjects} website
            {ctx.plan.maxProjects === 1 ? "" : "s"} used.
          </p>
        </div>
        {live && isOwner && sub?.stripe_customer_id && (
          <div style={{ minWidth: 200 }}>
            <BillingButton kind="portal" label="Manage billing" />
          </div>
        )}
      </div>

      {sp.checkout === "success" && (
        <div className="mg-panel mg-panel-pad" role="status" style={{ marginBottom: 16 }}>
          <span className="mg-badge ok" style={{ marginRight: 8 }}>Thank you</span>
          Stripe has your payment details. Your plan updates here as soon as Stripe confirms the subscription, usually within a few seconds. Refresh if it hasn&apos;t yet.
        </div>
      )}
      {sp.checkout === "canceled" && (
        <div className="mg-panel mg-panel-pad" role="status" style={{ marginBottom: 16 }}>
          <span className="mg-badge" style={{ marginRight: 8 }}>No change</span>
          Checkout was cancelled. Nothing was charged.
        </div>
      )}

      {limit.over && (
        <div className="mg-callout amber" style={{ marginBottom: 16 }}>
          <strong>You have {projects} websites; the {ctx.plan.name} plan includes {limit.max}.</strong> Your existing websites keep working and
          nothing is removed. You can&apos;t add another website until you&apos;re within the limit: archive one, or choose a bigger plan.
        </div>
      )}

      {(status || compActive) && (
        <section className="mg-panel mg-panel-pad" style={{ marginBottom: 16 }}>
          <div className="mg-stack">
            {status && sub && (
              <div className="mg-spread">
                <span>
                  Subscription: <strong>{MAGIC_PLANS.find((p) => p.id === sub.plan_id)?.name ?? "Free"}</strong>{" "}
                  <span className={`mg-badge ${status.tone}`}>{status.label}</span>
                </span>
                <span className="mg-faint">
                  {sub.current_period_end
                    ? sub.cancel_at_period_end || sub.status === "canceled"
                      ? `Ends ${formatDate(sub.current_period_end)}`
                      : `Renews ${formatDate(sub.current_period_end)}`
                    : null}
                </span>
              </div>
            )}
            {sub?.status === "past_due" && (
              <p style={{ margin: 0, color: "var(--amber, #b26b00)" }}>
                Your last payment didn&apos;t go through. Stripe will try again; update your card with <em>Manage billing</em> to keep your plan.
              </p>
            )}
            {compActive && sub && (
              <p className="mg-muted" style={{ margin: 0 }}>
                Magic Setup has given this workspace the <strong>{MAGIC_PLANS.find((p) => p.id === sub.comp_plan_id)?.name}</strong> plan
                {sub.comp_until ? ` until ${formatDate(sub.comp_until)}` : ""}. You aren&apos;t charged for it.
              </p>
            )}
          </div>
        </section>
      )}

      <div className="mg-pricing">
        {MAGIC_PLANS.map((plan) => {
          const current = plan.id === ctx.plan.id;
          let action: React.ReactNode;
          if (current) {
            action = <button className="mg-btn" disabled style={{ width: "100%" }}>Your plan</button>;
          } else if (!live) {
            action = (
              <button className="mg-btn" disabled aria-disabled="true" style={{ width: "100%" }} title="Paid plans open during early access">
                Available soon
              </button>
            );
          } else if (!isOwner) {
            action = <button className="mg-btn" disabled style={{ width: "100%" }} title="Only the workspace owner can change the plan">Ask the owner</button>;
          } else if (plan.id === "free") {
            action = paying ? <BillingButton kind="portal" label="Cancel in billing" /> : null;
          } else if (paying) {
            action = <BillingButton kind="portal" label={`Switch to ${plan.name}`} />;
          } else {
            action = <BillingButton kind="checkout" planId={plan.id as "builder" | "agency"} label={`Choose ${plan.name}`} primary />;
          }
          return (
            <div key={plan.id} className={`mg-panel mg-plan${current ? " featured" : ""}`}>
              <div className="mg-spread">
                <h2 style={{ fontSize: 18 }}>{plan.name}</h2>
                {current && <span className="mg-badge ok">Current plan</span>}
              </div>
              <div className="price">
                {formatPlanPrice(plan)}
                <small>/month</small>
              </div>
              <ul>
                {plan.highlights.map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
              <div style={{ marginTop: "auto" }}>{action}</div>
            </div>
          );
        })}
      </div>

      <div className="mg-grid-2" style={{ marginTop: 16, alignItems: "start" }}>
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>This month&apos;s activity</h2>
            <span className="mg-faint" style={{ fontSize: 13 }}>Since {formatDate(usage.since)}</span>
          </div>
          {usage.totals.length === 0 ? (
            <div className="mg-empty">Nothing yet this month.</div>
          ) : (
            <ul className="mg-list">
              {usage.totals.slice(0, 12).map((u) => (
                <li key={u.event} className="mg-spread">
                  <span>{usageLabel(u.event)}</span>
                  <strong>{u.total}</strong>
                </li>
              ))}
            </ul>
          )}
          <p className="mg-faint" style={{ padding: "0 20px 16px", margin: 0, fontSize: 13 }}>
            For your information only: plans are a flat monthly price, never charged by usage.
          </p>
        </section>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Included in your plan</h2></div>
          <ul className="mg-list">
            {PAID_FEATURES.map((f) => {
              const has = ctx.plan.features.includes(f);
              return (
                <li key={f} className="mg-spread">
                  <span>{FEATURE_LABELS[f]}</span>
                  <span className={`mg-badge ${has ? "ok" : ""}`}>{has ? "Included" : live ? "Upgrade" : "Included during early access"}</span>
                </li>
              );
            })}
          </ul>
        </section>
      </div>

      <div className="mg-stack" style={{ marginTop: 16 }}>
        {!live && (
          <div className="mg-callout">
            Paid plans open during early access. Nothing is charged today, and Magic will never move you to a paid plan
            without your explicit approval.
          </div>
        )}
        {live && (
          <div className="mg-callout">
            Payments are handled by Stripe. Magic never sees your card. You can change plan, update your card, download
            invoices or cancel at any time with <em>Manage billing</em>. Downgrading never deletes a website.
          </div>
        )}
        <div className="mg-callout amber">
          <strong>Platform costs are separate.</strong> GitHub, Vercel, Supabase, Resend and Stripe bill you directly,
          under their own plans, if you go beyond their free limits. Vercel&apos;s free Hobby plan is for personal,
          non-commercial use, and Supabase&apos;s free plan allows two free projects and pauses inactive ones. Magic always
          tells you before a step could create a charge.
        </div>
      </div>
    </>
  );
}
