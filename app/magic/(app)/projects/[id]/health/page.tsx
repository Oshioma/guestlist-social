import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { latestHealth } from "@/lib/magic/server/health";
import { HealthPanel } from "./HealthPanel";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const metadata: Metadata = { title: "Health" };

export default async function HealthPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, actor, project } = await loadProjectPage(id, "/health");
  // The latest recorded check (keyed to this account); no provider calls on page load.
  const report = await latestHealth(actor, project.id).catch(() => null);
  return <HealthPanel projectId={project.id} initial={report} canWrite={ctx.canWrite} />;
}
