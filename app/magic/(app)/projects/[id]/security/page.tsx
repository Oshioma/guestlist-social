import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { TabSection, StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";
import { SecurityAuditPanel } from "./SecurityAuditPanel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Security" };

type Finding = { code: string; severity: string; title: string; description: string; status: string; detected_at: string };
const SEV: Record<string, string> = { critical: "bad", high: "bad", medium: "warn", low: "", info: "info" };

export default async function SecurityPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, project } = await loadProjectPage(id, "/security");
  const rows = await getProjectRows<Finding>(ctx, "magic_security_findings", project.id, "code, severity, title, description, status, detected_at", { column: "detected_at", ascending: false });

  return (
    <TabSection
      title="Security"
      intro="Magic checks your website's security settings and explains anything that needs attention, in plain English."
      rows={rows}
      advanced={ctx.mode === "advanced"}
      columns={[
        { key: "sev", label: "Severity", render: (r) => <span className={`mg-badge ${SEV[r.severity] ?? ""}`}>{r.severity}</span> },
        { key: "t", label: "Finding", render: (r) => (<><strong>{r.title}</strong><div className="mg-faint">{r.description}</div></>) },
        { key: "s", label: "Status", render: (r) => r.status },
        { key: "c", label: "Code", advanced: true, render: (r) => <code>{r.code}</code> },
        { key: "d", label: "Found", advanced: true, render: (r) => formatDate(r.detected_at) },
      ]}
      emptyTitle="No security findings"
      emptyBody="Run the audit to check your website's services."
      aside={
        <div className="mg-stack">
          <SecurityAuditPanel projectId={project.id} />
          <StageNote stage="How fixes work">
            Each finding says how to fix it. Fixed problems are marked resolved the next time the audit runs. Database security rules are also
            checked whenever Magic changes your database.
          </StageNote>
        </div>
      }
    />
  );
}
