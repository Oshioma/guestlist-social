import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { TabSection, StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Backups" };

type Backup = { provider: string; kind: string; status: string; summary: string | null; created_at: string; expires_at: string | null; external_ref: string | null };

export default async function BackupsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, project } = await loadProjectPage(id, "/backups");
  const rows = await getProjectRows<Backup>(ctx, "magic_backups", project.id, "provider, kind, status, summary, created_at, expires_at, external_ref");

  return (
    <TabSection
      title="Backups and recovery"
      intro="Copies of your website's data you can restore from. Your code is already safe: GitHub keeps every version."
      rows={rows}
      advanced={ctx.mode === "advanced"}
      columns={[
        { key: "w", label: "When", render: (r) => formatDate(r.created_at) },
        { key: "k", label: "What", render: (r) => r.summary ?? r.kind },
        { key: "s", label: "Status", render: (r) => <span className={`mg-badge ${r.status === "completed" ? "ok" : r.status === "failed" ? "bad" : ""}`}>{r.status}</span> },
        { key: "e", label: "Kept until", advanced: true, render: (r) => formatDate(r.expires_at) },
        { key: "ref", label: "Reference", advanced: true, render: (r) => <code>{r.external_ref ?? "—"}</code> },
      ]}
      emptyTitle="No backups yet"
      emptyBody="Supported backups appear here once your database is connected."
      aside={
        <StageNote stage="Backups: Stage 8">
          What can be backed up depends on your Supabase plan. Magic will tell you exactly what's covered. Restoring
          always shows a plan first and needs your approval.
        </StageNote>
      }
    />
  );
}
