import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { TabSection, StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Deployments" };

type Deployment = { provider_deployment_id: string; url: string | null; state: string; target: string | null; git_ref: string | null; git_sha: string | null; commit_message: string | null; created_at: string };

const TONE: Record<string, string> = { ready: "ok", error: "bad", building: "warn", queued: "warn", canceled: "" };

export default async function DeploymentsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, project } = await loadProjectPage(id, "/deployments");
  const rows = await getProjectRows<Deployment>(ctx, "magic_deployments", project.id, "provider_deployment_id, url, state, target, git_ref, git_sha, commit_message, created_at");

  return (
    <TabSection
      title="Deployment history"
      intro="Every time your website is published. Each saved change to your code publishes automatically."
      rows={rows}
      advanced={ctx.mode === "advanced"}
      columns={[
        { key: "w", label: "When", render: (r) => formatDate(r.created_at) },
        { key: "s", label: "Status", render: (r) => <span className={`mg-badge ${TONE[r.state] ?? ""}`}>{r.state}</span> },
        { key: "t", label: "Where", render: (r) => (r.target === "production" ? "Live website" : "Preview") },
        { key: "m", label: "Change", render: (r) => r.commit_message ?? "—" },
        { key: "g", label: "Commit", advanced: true, render: (r) => <code>{r.git_sha?.slice(0, 7) ?? "—"}</code> },
        { key: "id", label: "Deployment ID", advanced: true, render: (r) => <code>{r.provider_deployment_id}</code> },
      ]}
      emptyTitle="No deployments yet"
      emptyBody="Your first deployment happens during setup, and you'll get a live link straight away."
      aside={<StageNote stage="Vercel: Stage 4 · Rollback: Stage 8">Build logs (with secrets removed) and one-step rollback are added as Vercel is switched on.</StageNote>}
    />
  );
}
