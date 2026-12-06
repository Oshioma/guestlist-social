import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { MAGIC_PLANS, formatPlanPrice } from "@/lib/magic/config/plans";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Plan and billing" };

export default async function BillingPage() {
  const ctx = await requireMagicContext("/magic/billing");
  const { count } = await ctx.supabase
    .from("magic_projects")
    .select("id", { count: "exact", head: true })
    .eq("account_id", ctx.accountId)
    .neq("status", "archived");

  return (
    <>
      <div className="mg-page-head">
        <div>
          <h1>Plan and billing</h1>
          <p>
            You&apos;re on the <strong>{ctx.plan.name}</strong> plan · {count ?? 0} of {ctx.plan.maxProjects} website
            {ctx.plan.maxProjects === 1 ? "" : "s"} used.
          </p>
        </div>
      </div>

      <div className="mg-pricing">
        {MAGIC_PLANS.map((plan) => {
          const current = plan.id === ctx.plan.id;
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
              <div style={{ marginTop: "auto" }}>
                {current ? (
                  <button className="mg-btn" disabled style={{ width: "100%" }}>
                    Your plan
                  </button>
                ) : (
                  <button className="mg-btn" disabled aria-disabled="true" style={{ width: "100%" }} title="Paid plans open during early access">
                    Available soon
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="mg-stack" style={{ marginTop: 16 }}>
        <div className="mg-callout">
          Paid plans open during early access. Nothing is charged today, and Magic will never move you to a paid plan
          without your explicit approval.
        </div>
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
