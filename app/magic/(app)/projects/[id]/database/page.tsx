import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Database" };

type Resource = { resource_type: string; external_id: string; external_name: string | null; status: string; metadata: Record<string, unknown>; created_at: string };

export default async function DatabasePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, project } = await loadProjectPage(id, "/database");
  const needed = project.setup_plan?.features.database;
  const resources = (await getProjectRows<Resource>(ctx, "magic_provider_resources", project.id, "resource_type, external_id, external_name, status, metadata, created_at")).filter(
    (r) => r.resource_type === "supabase_project"
  );
  const db = resources[0];

  return (
    <div className="mg-grid-2">
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Database</h2>
          {db ? <span className={`mg-badge ${db.status === "active" ? "ok" : ""}`}>{db.status}</span> : <span className="mg-badge">Not set up</span>}
        </div>
        <div className="mg-panel-pad mg-stack">
          <p className="mg-muted" style={{ fontSize: 14 }}>
            Your database stores your website&apos;s information (accounts, bookings, orders) in your own Supabase account.
            Security rules make sure each person can only see their own data.
          </p>
          {!needed && project.setup_plan && (
            <div className="mg-callout">This website doesn&apos;t need a database yet. If you add sign-ups or bookings later, Magic will add one.</div>
          )}
          {db && (
            <dl className="mg-faint">
              <div>Project: {db.external_name ?? "—"}</div>
              {ctx.mode === "advanced" && <div>Reference: <code>{db.external_id}</code></div>}
              <div>Created: {formatDate(db.created_at)}</div>
            </dl>
          )}
          {!db && needed && <p className="mg-faint">Created during setup. Before anything is created, Magic checks your Supabase plan and tells you about any charges.</p>}
        </div>
      </section>
      <div className="mg-stack">
        <StageNote stage="Supabase: Stage 5 · Health: Stage 8">
          Viewing tables, planning and applying approved changes, and checking security rules arrive with the Supabase
          integration. Changes are always shown to you first and applied only with your approval.
        </StageNote>
      </div>
    </div>
  );
}
