import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";
import { getProjectDatabase, listSupabaseConnections, supabaseAvailable } from "@/lib/magic/server/supabase";
import { listApprovals } from "@/lib/magic/server/approvals";
import { DatabasePanel, DatabaseTools } from "./DatabasePanel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Database" };

export default async function DatabasePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, actor, project } = await loadProjectPage(id, "/database");
  const needed = project.setup_plan?.features.database || project.setup_plan?.features.auth;
  const [db, connections, approvals] = await Promise.all([
    getProjectDatabase(actor, project.id, { live: true }),
    listSupabaseConnections(ctx.accountId),
    listApprovals(actor, { projectId: project.id, status: "pending", limit: 10 }),
  ]);
  const connected = connections.filter((c) => c.status === "connected");
  const orgs = connected.flatMap((c) => c.metadata?.organizations ?? []);
  const state = !supabaseAvailable() ? "unavailable" : connected.length ? "ready" : "not_connected";
  const createRequest = approvals.find((a) => a.action === "supabase.create_database" && new Date(a.expires_at).getTime() > Date.now());
  const changes = approvals.filter((a) => a.action === "supabase.apply_migration" && new Date(a.expires_at).getTime() > Date.now());

  return (
    <div className="mg-grid-2">
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Database</h2>
          {!db && <span className="mg-badge">Not set up</span>}
        </div>
        <div className="mg-panel-pad mg-stack">
          <p className="mg-muted" style={{ fontSize: 14 }}>
            Your database stores your website&apos;s information (accounts, bookings, orders) in your own Supabase account.
            Security rules make sure each person can only see their own data.
          </p>
          {!needed && project.setup_plan && !db && (
            <div className="mg-callout">This website doesn&apos;t need a database yet. If you add sign-ups or bookings later, you can add one here.</div>
          )}
          <DatabasePanel
            projectId={project.id}
            db={db}
            state={state}
            orgs={orgs}
            pendingApproval={createRequest ? { id: createRequest.id, summary: createRequest.summary } : null}
            canWrite={ctx.canWrite}
          />
          {db && ctx.mode === "advanced" && (
            <dl className="mg-faint">
              {db.ref && <div>Reference: <code>{db.ref}</code></div>}
              {db.apiUrl && <div>Address: <code>{db.apiUrl}</code></div>}
              {db.region && <div>Region: {db.region}</div>}
              <div>Created: {formatDate(db.createdAt)}</div>
            </dl>
          )}
        </div>
      </section>
      <div className="mg-stack">
        {changes.length > 0 && (
          <section className="mg-panel">
            <div className="mg-panel-head">
              <h2>Waiting for approval</h2>
            </div>
            <ul className="mg-panel-pad" style={{ margin: 0, paddingLeft: 32 }}>
              {changes.map((a) => (
                <li key={a.id}>
                  <a href={`/magic/approvals/${a.id}`}>{a.summary}</a>
                </li>
              ))}
            </ul>
          </section>
        )}
        {db?.status === "ready" ? (
          <section className="mg-panel">
            <div className="mg-panel-head">
              <h2>Tables and security</h2>
            </div>
            <div className="mg-panel-pad">
              <DatabaseTools projectId={project.id} canWrite={ctx.canWrite} />
            </div>
          </section>
        ) : (
          <StageNote stage="Health: Stage 8">
            Once the database is ready you can see its tables, check its security rules and approve changes here. Changes are
            always shown to you first and applied only with your approval.
          </StageNote>
        )}
      </div>
    </div>
  );
}
