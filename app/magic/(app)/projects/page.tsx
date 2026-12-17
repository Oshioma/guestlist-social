import Link from "next/link";
import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { listProjects, type Actor } from "@/lib/magic/server/projects";
import { SITE_TYPES } from "@/lib/magic/requirements";
import { ProjectStatusBadge, formatDate } from "../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Websites" };

export default async function ProjectsPage({ searchParams }: { searchParams: Promise<{ archived?: string }> }) {
  const ctx = await requireMagicContext("/magic/projects");
  const actor: Actor = { accountId: ctx.accountId, userId: ctx.user.id, supabase: ctx.supabase, plan: ctx.plan, canWrite: ctx.canWrite, via: "user" };
  const showArchived = (await searchParams).archived === "1";
  const projects = await listProjects(actor, { includeArchived: showArchived });
  const active = projects.filter((p) => p.status !== "archived");

  return (
    <>
      <div className="mg-page-head">
        <div>
          <h1>Websites</h1>
          <p>
            {active.length} of {ctx.plan.maxProjects} on your {ctx.plan.name} plan
          </p>
        </div>
        <div className="mg-row">
          <Link href={showArchived ? "/magic/projects" : "/magic/projects?archived=1"} className="mg-btn mg-btn-ghost">
            {showArchived ? "Hide archived" : "Show archived"}
          </Link>
          {ctx.canWrite && (
            <Link href="/magic/projects/new" className="mg-btn mg-btn-primary">
              New website
            </Link>
          )}
        </div>
      </div>

      <div className="mg-panel">
        {projects.length === 0 ? (
          <div className="mg-empty">
            <strong>No websites yet</strong>
            <Link href="/magic/onboarding">Start your first website</Link>
          </div>
        ) : (
          <div className="mg-table-wrap" tabIndex={0} role="region" aria-label="Scrollable table">
            <table className="mg-table">
              <thead>
                <tr>
                  <th>Website</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Address</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link href={p.status === "onboarding" ? `/magic/onboarding?project=${p.id}` : `/magic/projects/${p.id}`} style={{ fontWeight: 600 }}>
                        {p.name}
                      </Link>
                      {ctx.mode === "advanced" && <div className="mg-faint mono">{p.slug}</div>}
                    </td>
                    <td className="mg-muted">{SITE_TYPES.find((t) => t.id === p.site_type)?.label ?? "—"}</td>
                    <td>
                      <ProjectStatusBadge status={p.status} />
                    </td>
                    <td className="mg-muted">{p.primary_domain ?? p.live_url ?? "—"}</td>
                    <td className="mg-faint">{formatDate(p.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
