import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { requireMagicContext, isMagicPlatformAdmin } from "@/lib/magic/server/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { allProviderActivations } from "@/lib/magic/providers/registry";
import { encryptionConfigured } from "@/lib/magic/crypto";
import { magicSignupEnabled } from "@/lib/magic/server/flags";
import { MAGIC_MCP_LIVE_STAGE } from "@/lib/magic/mcp/catalog";
import { formatDate } from "../../_components/status";
import Link from "next/link";
import { platformMetrics } from "@/lib/magic/server/admin-metrics";
import { billingLive, billingMissingEnv } from "@/lib/magic/server/entitlements";
import { usageLabel } from "@/lib/magic/billing-rules";
import { launchReadiness } from "@/lib/magic/server/readiness";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Admin", robots: { index: false } };

// Platform administration. Restricted to magic_platform_admins (404 for
// everyone else, without revealing that the page exists). Shows aggregate
// metrics only. It never selects credentials, and customer-identifying detail
// is limited to what support needs.

async function countBy(table: string, column: string): Promise<Record<string, number>> {
  const admin = createAdminClient();
  const { data } = await admin.from(table).select(column).limit(10000);
  const out: Record<string, number> = {};
  for (const r of (data ?? []) as unknown as Record<string, string>[]) {
    const k = r[column] ?? "unknown";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

function Counts({ data }: { data: Record<string, number> }) {
  const entries = Object.entries(data).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return <div className="mg-empty">None yet.</div>;
  return (
    <ul className="mg-list">
      {entries.map(([k, v]) => (
        <li key={k} className="mg-spread">
          <span>{k}</span>
          <strong>{v}</strong>
        </li>
      ))}
    </ul>
  );
}

export default async function MagicAdminPage() {
  const ctx = await requireMagicContext("/magic/admin");
  if (!(await isMagicPlatformAdmin(ctx.user.id))) notFound();

  const admin = createAdminClient();
  const [readiness, metrics, accounts, projectsByStatus, connectionsByProvider, workflowsByStatus, jobsByStatus, subsByPlan, failures, completed] =
    await Promise.all([
      launchReadiness(),
      platformMetrics(),
      admin.from("magic_accounts").select("id", { count: "exact", head: true }),
      countBy("magic_projects", "status"),
      countBy("magic_provider_connections", "provider"),
      countBy("magic_workflows", "status"),
      countBy("magic_jobs", "status"),
      countBy("magic_subscriptions", "plan_id"),
      admin
        .from("magic_operation_logs")
        .select("action, summary, created_at")
        .in("outcome", ["failure", "denied"])
        .order("created_at", { ascending: false })
        .limit(15),
      admin.from("magic_workflows").select("started_at, completed_at").eq("status", "completed").not("started_at", "is", null).limit(1000),
    ]);

  const totalWorkflows = Object.values(workflowsByStatus).reduce((a, b) => a + b, 0);
  const done = workflowsByStatus.completed ?? 0;
  const durations = (completed.data ?? [])
    .map((w) => new Date(w.completed_at as string).getTime() - new Date(w.started_at as string).getTime())
    .filter((n) => Number.isFinite(n) && n > 0);
  const avgMin = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length / 60000) : null;
  const activeProjects = Object.entries(projectsByStatus).filter(([k]) => k !== "archived").reduce((a, [, v]) => a + v, 0);

  return (
    <>
      <div className="mg-page-head">
        <div>
          <h1>Magic administration</h1>
          <p>Platform-wide, aggregate view. Customer secrets are never shown here.</p>
        </div>
        <Link className="mg-btn" href="/magic/admin/accounts">Support: find an account</Link>
      </div>

      <section className="mg-panel" style={{ marginBottom: 16 }} aria-labelledby="ready-h">
        <div className="mg-panel-head">
          <h2 id="ready-h">Launch readiness</h2>
          <span className={`mg-badge ${readiness.some((r) => r.state === "missing") ? "warn" : "ok"}`}>
            {readiness.some((r) => r.state === "missing") ? `${readiness.filter((r) => r.state === "missing").length} to do` : "Ready"}
          </span>
        </div>
        <ul className="mg-list">
          {readiness.map((r) => (
            <li key={r.key} className="mg-spread">
              <span>
                {r.label}
                <span className="mg-faint" style={{ display: "block" }}>{r.detail}</span>
              </span>
              <span className={`mg-badge ${r.state === "ok" ? "ok" : r.state === "missing" ? "warn" : ""}`}>
                {r.state === "ok" ? "Done" : r.state === "missing" ? "Missing" : "Optional"}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <div className="mg-grid-3" style={{ marginBottom: 16 }}>
        <div className="mg-panel mg-stat">
          <div className="k">Monthly recurring revenue</div>
          <div className="v">${metrics.revenue.mrrUsd.toLocaleString("en-US")}</div>
          <div className="mg-faint">
            {metrics.revenue.paying.builder} Builder · {metrics.revenue.paying.agency} Agency · list price, before tax and Stripe fees
          </div>
        </div>
        <div className="mg-panel mg-stat">
          <div className="k">Billing health</div>
          <div className="v">{metrics.revenue.pastDue}</div>
          <div className="mg-faint">
            past due · {metrics.revenue.canceledLast30} cancelled in 30 days · {metrics.revenue.comped} complimentary
          </div>
        </div>
        <div className="mg-panel mg-stat">
          <div className="k">Billing</div>
          <div className="v" style={{ fontSize: 20 }}>{billingLive() ? "Live" : "Not configured"}</div>
          <div className="mg-faint">{metrics.webhookFailures} failed Stripe webhook{metrics.webhookFailures === 1 ? "" : "s"} in 30 days</div>
        </div>
      </div>

      <div className="mg-grid-2" style={{ marginBottom: 16, alignItems: "start" }}>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Funnel (accounts)</h2>{metrics.capped && <span className="mg-badge warn">Sampled</span>}</div>
          <div className="mg-table-wrap" tabIndex={0} role="region" aria-label="Scrollable table">
            <table className="mg-table">
              <thead><tr><th>Stage</th><th>Accounts</th><th>From previous</th><th>From sign-up</th></tr></thead>
              <tbody>
                {metrics.funnel.map((f) => (
                  <tr key={f.key}>
                    <td>{f.label}</td>
                    <td><strong>{f.count}</strong></td>
                    <td className="mg-faint">{f.ofPrevious === null ? "—" : `${f.ofPrevious}%`}</td>
                    <td className="mg-faint">{f.ofTop === null ? "—" : `${f.ofTop}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Usage, last 30 days</h2></div>
          {metrics.usage30.length === 0 ? (
            <div className="mg-empty">None yet.</div>
          ) : (
            <ul className="mg-list">
              {metrics.usage30.map((u) => (
                <li key={u.event} className="mg-spread">
                  <span>{usageLabel(u.event)}</span>
                  <span><strong>{u.total}</strong> <span className="mg-faint">· {u.accounts} account{u.accounts === 1 ? "" : "s"}</span></span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="mg-grid-3" style={{ marginBottom: 16 }}>
        <div className="mg-panel mg-stat">
          <div className="k">Customers</div>
          <div className="v">{accounts.count ?? 0}</div>
        </div>
        <div className="mg-panel mg-stat">
          <div className="k">Active websites</div>
          <div className="v">{activeProjects}</div>
        </div>
        <div className="mg-panel mg-stat">
          <div className="k">Setup completion</div>
          <div className="v">{totalWorkflows ? `${Math.round((done / totalWorkflows) * 100)}%` : "—"}</div>
          <div className="mg-faint">
            {done} done · {workflowsByStatus.failed ?? 0} failed · avg {avgMin ?? "—"} min
          </div>
        </div>
      </div>

      <div className="mg-grid-3" style={{ alignItems: "start" }}>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Websites by status</h2></div>
          <Counts data={projectsByStatus} />
        </section>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Connected platforms</h2></div>
          <Counts data={connectionsByProvider} />
        </section>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Subscriptions</h2></div>
          <Counts data={subsByPlan} />
        </section>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Workflows</h2></div>
          <Counts data={workflowsByStatus} />
        </section>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Background jobs</h2></div>
          <Counts data={jobsByStatus} />
        </section>
        <section className="mg-panel">
          <div className="mg-panel-head"><h2>Platform configuration</h2></div>
          <ul className="mg-list">
            <li className="mg-spread"><span>Public sign-up</span><span className={`mg-badge ${magicSignupEnabled() ? "ok" : ""}`}>{magicSignupEnabled() ? "Open" : "Closed"}</span></li>
            <li className="mg-spread"><span>Credential encryption key</span><span className={`mg-badge ${encryptionConfigured() ? "ok" : "warn"}`}>{encryptionConfigured() ? "Configured" : "Missing"}</span></li>
            <li className="mg-spread"><span>Magic billing (Stripe)</span><span className={`mg-badge ${billingLive() ? "ok" : "warn"}`} title={billingMissingEnv().join(", ")}>{billingLive() ? "Live" : `Missing ${billingMissingEnv().join(", ")}`}</span></li>
            <li className="mg-spread"><span>MCP server</span><span className="mg-badge">{MAGIC_MCP_LIVE_STAGE >= 2 ? "Live" : "Not live (Stage 2)"}</span></li>
          </ul>
        </section>
      </div>

      <section className="mg-panel" style={{ marginTop: 16 }}>
        <div className="mg-panel-head"><h2>Integration activation</h2></div>
        <div className="mg-table-wrap" tabIndex={0} role="region" aria-label="Scrollable table">
          <table className="mg-table">
            <thead>
              <tr><th>Provider</th><th>Status</th><th>Missing env (names)</th><th>Operator steps</th></tr>
            </thead>
            <tbody>
              {allProviderActivations().map((a) => (
                <tr key={a.provider}>
                  <td><strong>{a.provider}</strong></td>
                  <td><span className={`mg-badge ${a.status === "available" ? "ok" : "warn"}`}>{a.status}</span></td>
                  <td className="mg-faint">{a.missingEnv.length ? a.missingEnv.map((e) => <div key={e}><code>{e}</code></div>) : "—"}</td>
                  <td className="mg-faint"><ol style={{ margin: 0, paddingLeft: 16 }}>{a.operatorSteps.map((s) => <li key={s}>{s}</li>)}</ol></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="mg-panel" style={{ marginTop: 16 }}>
        <div className="mg-panel-head"><h2>Recent failures and denials</h2></div>
        {(failures.data ?? []).length === 0 ? (
          <div className="mg-empty">None.</div>
        ) : (
          <ul className="mg-list">
            {(failures.data ?? []).map((f, i) => (
              <li key={i} className="mg-spread">
                <span><code>{f.action as string}</code> · {f.summary as string}</span>
                <span className="mg-faint">{formatDate(f.created_at as string)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
