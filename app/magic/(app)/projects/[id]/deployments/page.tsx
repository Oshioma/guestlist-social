import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { TabSection, StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";
import { getProductionState, getProjectHosting, type DeploymentInfo } from "@/lib/magic/server/vercel";
import { RollbackPanel, type RollbackView } from "./RollbackPanel";
import { BuildLog } from "./BuildLog";

export const dynamic = "force-dynamic";
export const maxDuration = 30;
export const metadata: Metadata = { title: "Deployments" };

type Deployment = { provider_deployment_id: string; url: string | null; state: string; target: string | null; git_ref: string | null; git_sha: string | null; commit_message: string | null; created_at: string; created_at_provider: string | null; error_message: string | null; inspector_url: string | null };

const TONE: Record<string, string> = { ready: "ok", error: "bad", building: "warn", queued: "warn", canceled: "" };

export default async function DeploymentsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, actor, project } = await loadProjectPage(id, "/deployments");
  // Pull the latest from Vercel first (records them for this project only), then read through RLS.
  const hosting = await getProjectHosting(actor, project.id, { live: true }).catch(() => null);
  const prod = hosting ? await getProductionState(actor, project.id).catch(() => null) : null;
  const label = (d: DeploymentInfo | undefined) => (d ? (d.commitMessage?.split("\n")[0]?.slice(0, 80) ? `"${d.commitMessage.split("\n")[0].slice(0, 80)}"` : d.id) : null);
  const rollback: RollbackView | null = prod
    ? {
        currentLabel: label(prod.deployments.find((d) => d.id === prod.currentId)) ?? (prod.currentId ? prod.currentId : null),
        rolledBack: prod.rolledBack,
        changing: prod.changing,
        canUndo: !!prod.newestReadyId && prod.newestReadyId !== prod.currentId,
        targets: prod.rollbackTargets.slice(0, 5).map((t) => ({ id: t.id, label: label(prod.deployments.find((d) => d.id === t.id)) ?? t.id, createdAt: t.createdAt })),
      }
    : null;
  const rows = await getProjectRows<Deployment>(
    ctx,
    "magic_deployments",
    project.id,
    "provider_deployment_id, url, state, target, git_ref, git_sha, commit_message, created_at, created_at_provider, error_message, inspector_url"
  );

  return (
    <TabSection
      title="Deployment history"
      intro="Every time your website is published. Each saved change to your code publishes automatically."
      rows={rows}
      advanced={ctx.mode === "advanced"}
      columns={[
        { key: "w", label: "When", render: (r) => formatDate(r.created_at_provider ?? r.created_at) },
        {
          key: "s",
          label: "Status",
          render: (r) => (
            <>
              <span className={`mg-badge ${TONE[r.state] ?? ""}`}>{r.state}</span>
              {r.error_message && (
                <span className="mg-faint" style={{ display: "block", color: "var(--red)" }}>
                  {r.error_message}
                </span>
              )}
            </>
          ),
        },
        { key: "t", label: "Where", render: (r) => (r.target === "production" ? "Live website" : "Preview") },
        { key: "m", label: "Change", render: (r) => r.commit_message ?? "—" },
        { key: "g", label: "Commit", advanced: true, render: (r) => <code>{r.git_sha?.slice(0, 7) ?? "—"}</code> },
        { key: "id", label: "Deployment ID", advanced: true, render: (r) => <code>{r.provider_deployment_id}</code> },
        { key: "u", label: "Open", advanced: true, render: (r) => (r.url ? <a href={r.url} target="_blank" rel="noreferrer">Preview</a> : "—") },
        {
          key: "log",
          label: "Log",
          render: (r) => (hosting && r.provider_deployment_id.startsWith("dpl_") ? <BuildLog projectId={project.id} deploymentId={r.provider_deployment_id} /> : "—"),
        },
      ]}
      emptyTitle="No deployments yet"
      emptyBody="Your first deployment happens when you put the website on Vercel (Infrastructure page), and you'll get a live link straight away."
      aside={
        rollback ? (
          <RollbackPanel projectId={project.id} view={rollback} canWrite={ctx.canWrite} />
        ) : (
          <StageNote stage="Rollback">Build logs have secrets removed. Once the website is live on Vercel, you can roll back to an earlier version here.</StageNote>
        )
      }
    />
  );
}
