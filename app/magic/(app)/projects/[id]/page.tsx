import Link from "next/link";
import type { Metadata } from "next";
import { loadProjectPage } from "./load";
import { getProjectContext } from "@/lib/magic/server/projects";
import { getRecentActivity } from "@/lib/magic/server/queries";
import { getProviderInfo } from "@/lib/magic/config/providers";
import { DOMAIN_WORKFLOW_COPY } from "@/lib/magic/domains";
import { SITE_TYPES } from "@/lib/magic/requirements";
import { stepsForPlan } from "@/lib/magic/workflow/definition";
import { ProviderGlyph } from "../../../_components/Brand";
import { CopyButton } from "../../../_components/CopyButton";
import { formatDate } from "../../../_components/status";
import { archiveWebsite } from "../../../actions";
import { getSetupStatus } from "@/lib/magic/workflow/engine";
import { SetupProgress } from "./SetupProgress";
import { latestHealth } from "@/lib/magic/server/health";
import { STATUS_WORD } from "@/lib/magic/maintenance";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Website overview" };

const ANSWER: Record<string, string> = { yes: "Yes", no: "No", unsure: "Not sure yet" };

export default async function ProjectOverview({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, actor, project } = await loadProjectPage(id);
  const [context, activity, setup, health] = await Promise.all([
    getProjectContext(actor, project.id),
    getRecentActivity(ctx, { projectId: project.id, limit: 5 }),
    getSetupStatus(actor, project.id),
    latestHealth(actor, project.id).catch(() => null),
  ]);
  const problems = health ? health.checks.filter((c) => c.status === "fail" || c.status === "warn") : [];
  const plan = project.setup_plan;
  const r = project.requirements;
  const claudePrompt = `Magic, load my ${project.name} project.`;

  return (
    <div className="mg-grid-2">
      <div className="mg-stack">
        {!plan ? (
          <div className="mg-panel mg-empty">
            <strong>Finish describing your website</strong>
            Magic recommends a setup once a few questions are answered.
            <div style={{ marginTop: 12 }}>
              <Link href={`/magic/onboarding?project=${project.id}`} className="mg-btn mg-btn-primary">
                Continue
              </Link>
            </div>
          </div>
        ) : (
          <>
            <section className="mg-panel">
              <div className="mg-panel-head">
                <h2>Recommended setup</h2>
                <span className="mg-faint">{plan.templateLabel}</span>
              </div>
              <div className="mg-panel-pad" style={{ paddingTop: 4, paddingBottom: 4 }}>
                {plan.services
                  .filter((s) => s.necessity !== "not_needed")
                  .map((s) => (
                    <div key={s.provider} className="mg-svc">
                      <ProviderGlyph id={s.provider} size={36} />
                      <div>
                        <strong>{getProviderInfo(s.provider)?.name}</strong>
                        <p className="mg-muted" style={{ fontSize: 14 }}>
                          {s.reason}
                        </p>
                      </div>
                      <span className={`mg-badge ${s.necessity === "required" ? "ok" : s.necessity === "recommended" ? "info" : ""}`}>
                        {s.necessity === "required" ? "Needed" : s.necessity === "recommended" ? "Recommended" : "Optional"}
                      </span>
                    </div>
                  ))}
              </div>
            </section>

            {health && (
              <section className="mg-panel">
                <div className="mg-panel-head">
                  <h2>
                    Health <span className={`mg-badge ${health.overall === "ok" ? "ok" : health.overall === "fail" ? "bad" : health.overall === "warn" ? "warn" : ""}`}>{STATUS_WORD[health.overall]}</span>
                  </h2>
                  <Link href={`/magic/projects/${project.id}/health`} className="mg-faint">
                    Details
                  </Link>
                </div>
                <div className="mg-panel-pad">
                  {problems.length ? (
                    <ul style={{ margin: 0, paddingLeft: 20 }}>
                      {problems.slice(0, 3).map((c) => (
                        <li key={c.key}>
                          <strong>{c.title}:</strong> {c.detail}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mg-faint" style={{ margin: 0 }}>Everything Magic checked is working.</p>
                  )}
                  <p className="mg-faint" style={{ margin: "8px 0 0", fontSize: 13 }}>Checked {formatDate(health.checkedAt)}</p>
                </div>
              </section>
            )}

            <SetupProgress
              projectId={project.id}
              initial={setup}
              planned={stepsForPlan(plan).map((s) => ({ key: s.key, title: s.title, plain: s.plain, requiresApproval: !!s.requiresApproval }))}
              canWrite={ctx.canWrite}
              advanced={ctx.mode === "advanced"}
            />
          </>
        )}

        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Your answers</h2>
            {(project.status === "onboarding" || project.status === "planned") && (
              <Link href={`/magic/onboarding?project=${project.id}`} className="mg-faint">
                Edit
              </Link>
            )}
          </div>
          <table className="mg-table">
            <tbody>
              <tr>
                <td className="mg-muted">Type</td>
                <td>{SITE_TYPES.find((t) => t.id === r.siteType)?.label ?? "—"}</td>
              </tr>
              <tr>
                <td className="mg-muted">Description</td>
                <td>{r.description || "—"}</td>
              </tr>
              <tr>
                <td className="mg-muted">Domain</td>
                <td>{r.hasDomain === "yes" ? r.domain : r.hasDomain ? "Not yet" : "—"}</td>
              </tr>
              <tr>
                <td className="mg-muted">Sign-up and log-in</td>
                <td>{ANSWER[r.needsAccounts ?? ""] ?? "—"}</td>
              </tr>
              <tr>
                <td className="mg-muted">Sends emails</td>
                <td>{ANSWER[r.needsEmail ?? ""] ?? "—"}</td>
              </tr>
              <tr>
                <td className="mg-muted">Takes payments</td>
                <td>{ANSWER[r.needsPayments ?? ""] ?? "—"}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>

      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <strong style={{ fontSize: 14 }}>Continue in Claude</strong>
          <p className="mg-faint" style={{ marginTop: 4 }}>
            Once Magic is connected to Claude, start a new conversation and say:
          </p>
          <div className="mg-row" style={{ marginTop: 8 }}>
            <code style={{ background: "var(--bg-2)", padding: "6px 10px", borderRadius: 7, flex: 1 }}>{claudePrompt}</code>
            <CopyButton value={claudePrompt} />
          </div>
        </section>

        {plan && (
          <section className="mg-panel mg-panel-pad">
            <strong style={{ fontSize: 14 }}>Web address</strong>
            <p className="mg-faint" style={{ marginTop: 4 }}>
              {DOMAIN_WORKFLOW_COPY[plan.domainWorkflow].plain}
            </p>
          </section>
        )}

        <section className="mg-panel mg-panel-pad">
          <strong style={{ fontSize: 14 }}>Project memory</strong>
          <p className="mg-faint" style={{ marginTop: 4 }}>
            {context
              ? `Magic keeps notes on how ${project.name} is built so Claude can pick up in any conversation. Last updated ${formatDate(context.updated_at)}.`
              : "Created when your setup plan is ready."}
          </p>
        </section>

        <section className="mg-panel">
          <div className="mg-panel-head">
            <h3>Recent activity</h3>
            <Link href={`/magic/projects/${project.id}/activity`} className="mg-faint">
              View all
            </Link>
          </div>
          {activity.length === 0 ? (
            <div className="mg-empty">No activity yet.</div>
          ) : (
            <ul className="mg-list">
              {activity.map((a) => (
                <li key={a.id}>
                  <span style={{ fontSize: 14 }}>{a.summary}</span>
                  <div className="mg-faint">{formatDate(a.created_at)}</div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {ctx.canWrite && (
          <form action={archiveWebsite} className="mg-panel mg-panel-pad">
            <input type="hidden" name="projectId" value={project.id} />
            <strong style={{ fontSize: 14 }}>Archive in Magic</strong>
            <p className="mg-faint" style={{ margin: "4px 0 10px" }}>
              Hides this website from Magic. Your code, hosting, database and domain are not changed or deleted.
            </p>
            <button type="submit" className="mg-btn mg-btn-sm mg-btn-danger">
              Archive website
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
