import Link from "next/link";
import { notFound } from "next/navigation";
import {
  getClient,
  getProject,
  listActiveJobs,
  listProjectAssets,
  listStylePresets,
} from "@/lib/video/server";
import { formatDuration } from "@/lib/video/types";
import AutoRefresh from "../../_components/AutoRefresh";
import { Card, ProjectStatusPill, primaryBtn, secondaryBtn } from "../../_components/ui";
import FootageUploader from "./FootageUploader";
import AssetGrid from "./AssetGrid";

export const dynamic = "force-dynamic";

export default async function VideoProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const project = await getProject(id);
  if (!project) notFound();

  const [client, assets, jobs, presets] = await Promise.all([
    getClient(project.client_id),
    listProjectAssets(project.id),
    listActiveJobs(project.id),
    listStylePresets(true),
  ]);

  const processing = assets.some((a) => a.status === "uploaded" || a.status === "processing");
  const ready = assets.filter((a) => a.status === "ready");
  const totalS = ready.reduce((s, a) => s + Number(a.duration_s ?? 0), 0);
  const style = presets.find((p) => p.id === project.style_preset_id)?.name ?? "Let AI choose";

  const settings = [
    project.reel_count == null ? "AI decides how many reels" : `${project.reel_count} reel${project.reel_count === 1 ? "" : "s"}`,
    project.reel_duration_s == null ? "AI picks length" : `${project.reel_duration_s}s each`,
    project.aspect_ratio,
    style,
    project.approve_plan_first ? "Approve plan first" : "Make straight away",
    project.allow_reuse ? "Shots may repeat" : "No repeated shots",
  ];

  return (
    <div className="space-y-6">
      <AutoRefresh active={processing || jobs.length > 0} />

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href={`/video/clients/${project.client_id}`} className="text-xs font-medium uppercase tracking-wide text-zinc-500 hover:text-zinc-900">
            {client?.name ?? "Client"}
          </Link>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">{project.name}</h1>
          <div className="mt-2 flex items-center gap-2">
            <ProjectStatusPill status={project.status} />
            {project.status_message && <span className="text-sm text-zinc-500">{project.status_message}</span>}
          </div>
        </div>
        <Link href={`/video/projects/${project.id}/edit`} className={secondaryBtn}>
          Edit brief
        </Link>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card className="space-y-4">
            <div className="flex items-baseline justify-between">
              <h2 className="text-base font-semibold">Footage</h2>
              <span className="text-sm text-zinc-500">
                {assets.length} file{assets.length === 1 ? "" : "s"}
                {totalS > 0 ? ` · ${formatDuration(totalS)} ready` : ""}
              </span>
            </div>
            <FootageUploader projectId={project.id} clientId={project.client_id} />
            <AssetGrid assets={assets} jobs={jobs} />
          </Card>

          <Card className="space-y-3">
            <h2 className="text-base font-semibold">Reels</h2>
            <p className="text-sm text-zinc-600">
              Once your footage is ready, we&apos;ll analyse it against the brief and make your reels here.
            </p>
            <button className={primaryBtn} disabled title="Footage analysis is being built next">
              Make my reels
            </button>
            <p className="text-xs text-zinc-500">Coming in the next update: footage analysis, reel planning and rendering.</p>
          </Card>
        </div>

        <div className="space-y-6">
          <Card className="space-y-3">
            <h2 className="text-base font-semibold">Brief</h2>
            {project.objective && <div className="text-sm font-medium">{project.objective}</div>}
            <p className="whitespace-pre-wrap text-sm text-zinc-600">{project.brief}</p>
            <BriefBit label="Must-have shots" value={project.must_have} />
            <BriefBit label="Avoid" value={project.avoid} />
            <BriefBit label="Key messages" value={project.key_messages} />
            <BriefBit label="Audience" value={project.audience} />
            <BriefBit label="Call to action" value={project.call_to_action} />
            <BriefBit label="Notes" value={project.extra_notes} />
          </Card>
          <Card className="space-y-2">
            <h2 className="text-base font-semibold">Settings</h2>
            <ul className="space-y-1 text-sm text-zinc-600">
              {settings.map((s) => (
                <li key={s}>· {s}</li>
              ))}
            </ul>
          </Card>
        </div>
      </div>
    </div>
  );
}

function BriefBit({ label, value }: { label: string; value: string }) {
  if (!value.trim()) return null;
  return (
    <div className="text-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-zinc-400">{label}</div>
      <p className="whitespace-pre-wrap text-zinc-700">{value}</p>
    </div>
  );
}
