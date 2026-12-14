import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { StageNote } from "../../../../_components/TabSection";
import { listBackups, type BackupsOverview } from "@/lib/magic/server/backups";
import { MagicError } from "@/lib/magic/server/projects";
import { BackupsPanel } from "./BackupsPanel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Backups" };

export default async function BackupsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, actor, project } = await loadProjectPage(id, "/backups");
  let overview: BackupsOverview;
  try {
    overview = await listBackups(actor, project.id);
  } catch (e) {
    overview = { snapshots: [], database: null, databaseProblem: e instanceof MagicError ? e.message : "Couldn't load backups just now." };
  }

  return (
    <div className="mg-grid-2">
      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <h2 style={{ marginTop: 0 }}>Backups and recovery</h2>
          <p className="mg-muted" style={{ fontSize: 14, margin: 0 }}>
            Your code is already safe: GitHub keeps every version, and Vercel keeps every deployment, so an earlier version can go back live in a minute. Your database is backed up by Supabase, depending on its plan. Magic keeps a record of everything else.
          </p>
        </section>
        <BackupsPanel projectId={project.id} canWrite={ctx.canWrite} initial={overview} />
      </div>
      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <h3 style={{ marginTop: 0 }}>What&apos;s covered</h3>
          <ul className="mg-muted" style={{ fontSize: 14, paddingLeft: 18, margin: 0 }}>
            <li><strong>Code:</strong> every commit on GitHub and every deployment on Vercel.</li>
            <li><strong>Database:</strong> Supabase Pro and above keep daily backups (7 days on Pro); point-in-time recovery is a paid add-on. The Free plan has none: download your own with the Supabase CLI.</li>
            <li><strong>Settings:</strong> Magic&apos;s configuration snapshots. Secret values are never stored, so after a loss you get each key again from its provider.</li>
          </ul>
        </section>
        <StageNote stage="Approval first">
          Restoring the database or putting an earlier version live always shows the plan, and what will be lost, before you approve it.
        </StageNote>
      </div>
    </div>
  );
}
