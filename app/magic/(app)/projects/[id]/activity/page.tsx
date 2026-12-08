import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getRecentActivity, type ActivityRow } from "@/lib/magic/server/queries";
import { TabSection } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Activity" };

const ACTOR: Record<string, string> = { user: "You", claude: "Claude", system: "Magic", admin: "Magic support" };

export default async function ActivityPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, project } = await loadProjectPage(id, "/activity");
  const rows = await getRecentActivity(ctx, { projectId: project.id, limit: 200 });

  return (
    <TabSection<ActivityRow>
      title="Activity history"
      intro="Everything that has happened to this website through Magic: from this website, from Claude, and from Magic itself."
      rows={rows}
      advanced={ctx.mode === "advanced"}
      columns={[
        { key: "w", label: "When", render: (r) => <span className="mg-faint">{formatDate(r.created_at)}</span> },
        { key: "who", label: "Who", render: (r) => ACTOR[r.actor_type] ?? r.actor_type },
        { key: "what", label: "What", render: (r) => r.summary },
        { key: "o", label: "Result", render: (r) => <span className={`mg-badge ${r.outcome === "success" ? "ok" : r.outcome === "pending" ? "warn" : "bad"}`}>{r.outcome}</span> },
        { key: "a", label: "Action", advanced: true, render: (r) => <code>{r.action}</code> },
      ]}
      emptyTitle="No activity yet"
      emptyBody="Every action will be recorded here."
    />
  );
}
