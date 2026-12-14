import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { requireMagicContext, isMagicPlatformAdmin } from "@/lib/magic/server/context";
import { getAccountForSupport, type SupportAccountView } from "@/lib/magic/server/support";
import { MagicError } from "@/lib/magic/server/projects";
import { getMagicPlan } from "@/lib/magic/config/plans";
import { usageLabel } from "@/lib/magic/billing-rules";
import { formatDate } from "../../../../_components/status";
import { CompForm, RevokeCompForm, ResumeWorkflowForm } from "./SupportActions";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Support · Account", robots: { index: false } };

export default async function SupportAccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireMagicContext(`/magic/admin/accounts/${encodeURIComponent(id)}`);
  if (!(await isMagicPlatformAdmin(ctx.user.id))) notFound();
  let v: SupportAccountView;
  try {
    v = await getAccountForSupport(ctx.user.id, id);
  } catch (e) {
    if (e instanceof MagicError && e.code === "not_found") notFound();
    throw e;
  }
  const sub = v.subscription;
  const compActive = Boolean(sub?.comp_plan_id && (!sub.comp_until || new Date(sub.comp_until).getTime() > Date.now()));

  return (
    <>
      <div className="mg-page-head">
        <div>
          <p className="mg-faint"><Link href="/magic/admin">Admin</Link> / <Link href="/magic/admin/accounts">Accounts</Link> /</p>
          <h1>{v.account.name}</h1>
          <p>
            Effective plan <strong>{v.effectivePlan}</strong> · created {formatDate(v.account.created_at)} · <code className="mg-faint">{v.account.id}</code>
          </p>
        </div>
      </div>
      <div className="mg-callout" style={{ marginBottom: 16 }}>
        This view was recorded in the customer&apos;s activity log. Credentials and setting values are never shown here.
      </div>

      <div className="mg-grid-2" style={{ alignItems: "start" }}>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Billing</h2></div>
          <div className="mg-panel-pad mg-stack">
            {sub ? (
              <ul className="mg-list" style={{ margin: 0 }}>
                <li className="mg-spread"><span>Subscription</span><span>{getMagicPlan(sub.plan_id).name} · {sub.status}</span></li>
                <li className="mg-spread"><span>Period end</span><span>{sub.current_period_end ? formatDate(sub.current_period_end) : "—"}{sub.cancel_at_period_end ? " (cancelling)" : ""}</span></li>
                <li className="mg-spread"><span>Stripe customer</span><span>{sub.has_stripe_customer ? "Yes" : "No"}</span></li>
                <li className="mg-spread">
                  <span>Complimentary plan</span>
                  <span>{compActive ? `${getMagicPlan(sub.comp_plan_id).name}${sub.comp_until ? ` until ${formatDate(sub.comp_until)}` : ""}` : "None"}</span>
                </li>
                {compActive && sub.comp_reason && <li className="mg-faint">Reason: {sub.comp_reason}</li>}
              </ul>
            ) : (
              <p className="mg-muted" style={{ margin: 0 }}>No subscription record (Free plan).</p>
            )}
            <CompForm accountId={v.account.id} hasComp={compActive} />
            {compActive && <RevokeCompForm accountId={v.account.id} />}
            <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
              Paid subscriptions are changed by the customer in Stripe&apos;s portal (or by you in Stripe&apos;s dashboard); this page never charges or refunds.
            </p>
          </div>
        </section>

        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Members</h2></div>
          <ul className="mg-list">
            {v.members.map((m) => (
              <li key={m.user_id} className="mg-spread">
                <span>{m.email ?? <code>{m.user_id}</code>}</span>
                <span className="mg-badge plain">{m.role}</span>
              </li>
            ))}
          </ul>
        </section>

        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Websites</h2></div>
          {v.projects.length === 0 ? (
            <div className="mg-empty">None.</div>
          ) : (
            <ul className="mg-list">
              {v.projects.map((p) => (
                <li key={p.id} className="mg-spread">
                  <span><strong>{p.name}</strong> <span className="mg-faint">{p.primary_domain ?? p.live_url ?? ""}</span></span>
                  <span className="mg-badge plain">{p.status}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Setups</h2></div>
          {v.workflows.length === 0 ? (
            <div className="mg-empty">None.</div>
          ) : (
            <ul className="mg-list">
              {v.workflows.map((w) => (
                <li key={w.id}>
                  <div className="mg-spread">
                    <span>
                      {v.projects.find((p) => p.id === w.project_id)?.name ?? "Website"} · <code>{w.current_step ?? "—"}</code>
                    </span>
                    <span className={`mg-badge ${w.status === "failed" ? "bad" : w.status === "completed" ? "ok" : ""}`}>{w.status}</span>
                  </div>
                  {w.last_error && <p className="mg-faint" style={{ margin: "4px 0 0" }}>{w.last_error}</p>}
                  {w.status === "failed" && <ResumeWorkflowForm accountId={v.account.id} workflowId={w.id} />}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Usage this month</h2></div>
          {v.usage.length === 0 ? (
            <div className="mg-empty">None.</div>
          ) : (
            <ul className="mg-list">
              {v.usage.map((u) => (
                <li key={u.event} className="mg-spread"><span>{usageLabel(u.event)}</span><strong>{u.total}</strong></li>
              ))}
            </ul>
          )}
        </section>

        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Recent activity</h2></div>
          <ul className="mg-list">
            {v.activity.map((a, i) => (
              <li key={i} className="mg-spread">
                <span>
                  <span className={`mg-badge ${a.outcome === "failure" || a.outcome === "denied" ? "bad" : "plain"}`} style={{ marginRight: 6 }}>{a.actor_type}</span>
                  {a.summary}
                </span>
                <span className="mg-faint">{formatDate(a.created_at)}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}
