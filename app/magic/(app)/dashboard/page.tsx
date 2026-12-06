import Link from "next/link";
import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { listProjects, type Actor } from "@/lib/magic/server/projects";
import { getConnections, getRecentActivity, getOpenFindings, getPendingApprovals } from "@/lib/magic/server/queries";
import { MAGIC_PROVIDERS } from "@/lib/magic/config/providers";
import { MAGIC_MCP_LIVE_STAGE } from "@/lib/magic/mcp/catalog";
import { ProjectStatusBadge, formatDate } from "../../_components/status";
import { ProviderGlyph } from "../../_components/Brand";
import { serviceState, ServiceCell, type ResourceLite } from "../../_components/ProjectServices";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Dashboard" };

export default async function DashboardPage() {
  const ctx = await requireMagicContext("/magic/dashboard");
  const actor: Actor = { accountId: ctx.accountId, userId: ctx.user.id, supabase: ctx.supabase, plan: ctx.plan, canWrite: ctx.canWrite, via: "user" };

  const [projects, connections, activity, findings, approvals, resourcesRes] = await Promise.all([
    listProjects(actor),
    getConnections(ctx),
    getRecentActivity(ctx, { limit: 8 }),
    getOpenFindings(ctx),
    getPendingApprovals(ctx),
    ctx.supabase.from("magic_provider_resources").select("project_id, provider, resource_type, status").eq("account_id", ctx.accountId),
  ]);
  const resources = (resourcesRes.data ?? []) as ResourceLite[];
  const advanced = ctx.mode === "advanced";

  // Outstanding actions, most important first, in plain English.
  const todo: { title: string; body: string; href: string; cta: string }[] = [];
  const draft = projects.find((p) => p.status === "onboarding");
  if (draft) todo.push({ title: `Finish describing ${draft.name}`, body: "A few quick questions left.", href: `/magic/onboarding?project=${draft.id}`, cta: "Continue" });
  for (const a of approvals) todo.push({ title: "Approval needed", body: a.summary as string, href: `/magic/projects/${a.project_id}`, cta: "Review" });
  const planned = projects.find((p) => p.status === "planned");
  if (planned && connections.filter((c) => c.status === "connected").length === 0)
    todo.push({ title: "Connect your accounts", body: `${planned.name} is ready to set up once your accounts are connected.`, href: "/magic/connect", cta: "Connect" });
  if (MAGIC_MCP_LIVE_STAGE < 2)
    todo.push({ title: "Add Magic to Claude", body: "See how the Claude connector works. It's switching on during early access.", href: "/magic/claude", cta: "View" });

  return (
    <>
      <div className="mg-page-head">
        <div>
          <h1>Your websites</h1>
          <p>
            {ctx.accountName} · {ctx.plan.name} plan · {projects.length} of {ctx.plan.maxProjects} website
            {ctx.plan.maxProjects === 1 ? "" : "s"}
          </p>
        </div>
        {ctx.canWrite && (
          <Link href={draft ? `/magic/onboarding?project=${draft.id}` : "/magic/projects/new"} className="mg-btn mg-btn-primary">
            {draft ? "Continue setup" : "New website"}
          </Link>
        )}
      </div>

      {findings.length > 0 && (
        <div className="mg-callout red" style={{ marginBottom: 16 }}>
          <strong>{findings.length} security warning{findings.length === 1 ? "" : "s"}.</strong> Open the website's Security tab
          for details and the recommended fix.
        </div>
      )}

      <div className="mg-grid-2">
        <div className="mg-stack">
          <section className="mg-panel" aria-labelledby="sites-h">
            <div className="mg-panel-head">
              <h2 id="sites-h">Websites</h2>
              <Link href="/magic/projects" className="mg-faint">
                View all
              </Link>
            </div>
            {projects.length === 0 ? (
              <div className="mg-empty">
                <strong>No websites yet</strong>
                Tell us what you'd like to build. It takes about two minutes.
                <div style={{ marginTop: 14 }}>
                  <Link href="/magic/onboarding" className="mg-btn mg-btn-primary">
                    Start your first website
                  </Link>
                </div>
              </div>
            ) : (
              projects.map((p) => (
                <div key={p.id} className="mg-site">
                  <div className="mg-site-name">
                    <Link href={`/magic/projects/${p.id}`}>{p.name}</Link>
                    <span className="mg-faint">
                      {p.primary_domain ?? (p.live_url ? p.live_url.replace(/^https?:\/\//, "") : "No address yet")}
                    </span>
                    <div style={{ marginTop: 4 }}>
                      <ProjectStatusBadge status={p.status} />
                    </div>
                    {advanced && <code className="mg-faint">{p.id}</code>}
                  </div>
                  <ServiceCell label="Code" state={serviceState(p, "github", resources)} />
                  <ServiceCell label="Hosting" state={serviceState(p, "vercel", resources)} />
                  <ServiceCell label="Database" state={serviceState(p, "supabase", resources)} />
                  <ServiceCell label="Email" state={serviceState(p, "resend", resources)} />
                  <div className="mg-row mg-site-actions" style={{ justifyContent: "flex-end" }}>
                    {p.live_url && (
                      <a href={p.live_url} target="_blank" rel="noopener noreferrer" className="mg-btn mg-btn-sm">
                        Open website
                      </a>
                    )}
                    <Link href={p.status === "onboarding" ? `/magic/onboarding?project=${p.id}` : `/magic/projects/${p.id}`} className="mg-btn mg-btn-sm">
                      {p.status === "onboarding" ? "Continue" : "Manage"}
                    </Link>
                  </div>
                </div>
              ))
            )}
          </section>

          <section className="mg-panel" aria-labelledby="act-h">
            <div className="mg-panel-head">
              <h2 id="act-h">Recent activity</h2>
            </div>
            {activity.length === 0 ? (
              <div className="mg-empty">Nothing yet. Everything Magic does will be listed here.</div>
            ) : (
              <ul className="mg-list">
                {activity.map((a) => (
                  <li key={a.id} className="mg-spread">
                    <span>
                      {a.summary}
                      {advanced && <code className="mg-faint"> · {a.action}</code>}
                    </span>
                    <span className="mg-faint">
                      {a.actor_type === "claude" ? "via Claude · " : ""}
                      {formatDate(a.created_at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <div className="mg-stack">
          {todo.length > 0 && (
            <section className="mg-panel" aria-labelledby="todo-h">
              <div className="mg-panel-head">
                <h2 id="todo-h">To do</h2>
              </div>
              <ul className="mg-list">
                {todo.map((t, i) => (
                  <li key={i} className="mg-spread">
                    <span>
                      <strong style={{ fontSize: 14 }}>{t.title}</strong>
                      <br />
                      <span className="mg-faint">{t.body}</span>
                    </span>
                    <Link href={t.href} className="mg-btn mg-btn-sm">
                      {t.cta}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="mg-panel" aria-labelledby="conn-h">
            <div className="mg-panel-head">
              <h2 id="conn-h">Connected platforms</h2>
              <Link href="/magic/connect" className="mg-faint">
                Manage
              </Link>
            </div>
            <ul className="mg-list">
              {MAGIC_PROVIDERS.filter((p) => p.tier === "core").map((p) => {
                const c = connections.find((x) => x.provider === p.id);
                return (
                  <li key={p.id} className="mg-spread">
                    <span className="mg-row">
                      <ProviderGlyph id={p.id} size={22} />
                      {p.name}
                    </span>
                    {c?.status === "connected" ? (
                      <span className="mg-badge ok">{c.external_account_name ?? "Connected"}</span>
                    ) : (
                      <span className="mg-badge">Not connected</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="mg-panel mg-panel-pad">
            <strong style={{ fontSize: 14 }}>Estimated costs</strong>
            <p className="mg-faint" style={{ marginTop: 4 }}>
              Shown here once your accounts are connected and reliable figures are available. Magic Setup:{" "}
              {ctx.plan.priceMonthlyUsd === 0 ? "free" : `$${ctx.plan.priceMonthlyUsd}/month`}.
            </p>
          </section>
        </div>
      </div>
    </>
  );
}
