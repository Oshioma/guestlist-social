import Link from "next/link";
import { notFound } from "next/navigation";
import {
  getBrandKit,
  getClient,
  getProject,
  listActiveJobs,
  listFailedJobs,
  listProjectAssets,
  listProjectReels,
  exportDownloadUrl,
  listProjectSegments,
  listStylePresets,
  listMusicTracks,
} from "@/lib/video/server";
import { formatDuration, friendlyJobError, isOutOfCredit, type AnalysisReport, type PlanSummary } from "@/lib/video/types";
import AutoRefresh from "../../_components/AutoRefresh";
import { Card, ProjectStatusPill, secondaryBtn } from "../../_components/ui";
import FootageUploader from "./FootageUploader";
import AssetGrid from "./AssetGrid";
import CreditBanner from "./CreditBanner";
import FootageBrowser from "./FootageBrowser";
import RecheckButton from "./RecheckButton";
import ReelPlan from "./ReelPlan";
import MusicCard from "./MusicCard";
import CaptionsCard from "./CaptionsCard";
import BrandingCard from "./BrandingCard";

export const dynamic = "force-dynamic";

export default async function VideoProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const project = await getProject(id);
  if (!project) notFound();

  const [client, assets, jobs, failedJobs, presets, tracks, kit] = await Promise.all([
    getClient(project.client_id),
    listProjectAssets(project.id),
    listActiveJobs(project.id),
    listFailedJobs(project.id),
    listStylePresets(true),
    listMusicTracks(project.client_id, { withUrls: true }),
    getBrandKit(project.client_id),
  ]);
  const segments = await listProjectSegments(project.id, assets);
  const reels = await listProjectReels(project.id, assets, segments);
  const plan = "generated_at" in project.plan ? (project.plan as PlanSummary) : null;
  const exportUrl = await exportDownloadUrl(project, reels);
  const reelJobs = Object.fromEntries(
    jobs
      .filter((j) => j.kind === "render" && j.reel_id)
      .map((j) => [j.reel_id as string, { status: j.status, progress: j.progress, message: j.message }])
  );
  const exporting = jobs.some((j) => j.kind === "export");
  const report = "stats" in project.analysis ? (project.analysis as AnalysisReport) : null;
  const reportCurrent = report?.brief_version === project.brief_version;
  const analysing = jobs.filter((j) => j.kind === "analyse");
  const matching = jobs.some((j) => j.kind === "match");
  const matchFailed = failedJobs.find((j) => j.kind === "match");
  const analysedCount = assets.filter((a) => a.analysed_at).length;
  const busyAssets = new Set(jobs.map((j) => j.asset_id));
  const outOfCredit = new Set(
    failedJobs
      .filter((j) => (j.kind === "analyse" || j.kind === "orient") && isOutOfCredit(j.error) && !busyAssets.has(j.asset_id))
      .map((j) => j.asset_id)
      .filter((id) => assets.some((a) => a.id === id && !a.analysed_at))
  ).size;
  const planning = jobs.some((j) => j.kind === "plan");
  const canPlan = Boolean(report && reportCurrent) && !matching && analysing.length === 0 && !planning;
  const blockedReason =
    analysing.length > 0
      ? "Waiting for the footage analysis to finish."
      : matching
        ? "Checking the footage against the brief…"
        : !report
          ? "Upload footage first. It's analysed automatically."
          : !reportCurrent
            ? "The brief changed. Re-check the footage against it first."
            : null;
  const mustHaveText = Object.fromEntries(
    (report?.requirements.must_haves ?? []).map((m) => [m.id, m.text])
  );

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

      <CreditBanner projectId={project.id} count={outOfCredit} />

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
            <AssetGrid assets={assets} jobs={jobs} failedJobs={failedJobs} />
          </Card>

          <Card className="space-y-3">
            <div className="flex items-baseline justify-between">
              <h2 className="text-base font-semibold">Reels</h2>
              {reels.length > 0 && plan?.generated_at && (
                <span className="text-xs text-zinc-400">
                  Planned {new Date(plan.generated_at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}
                </span>
              )}
            </div>
            <ReelPlan
              projectId={project.id}
              reels={reels}
              plan={plan}
              approved={Boolean(project.plan_approved_at)}
              approvePlanFirst={project.approve_plan_first}
              canPlan={canPlan}
              planning={planning}
              blockedReason={blockedReason}
              reelJobs={reelJobs}
              exportUrl={exportUrl}
              exporting={exporting}
            />
          </Card>

          {(analysedCount > 0 || analysing.length > 0) && (
            <Card className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold">What&apos;s in the footage</h2>
                  {report && (
                    <p className="mt-1 text-sm text-zinc-500">
                      {report.stats.usable} usable moments from {formatDuration(report.stats.footage_s)} of footage
                      {reportCurrent ? ` · ${report.stats.relevant} fit the brief` : ""}
                    </p>
                  )}
                </div>
                {analysedCount > 0 && <RecheckButton projectId={project.id} disabled={matching || analysing.length > 0} />}
              </div>

              {analysing.length > 0 && (
                <Progress
                  label={`Analysing ${analysing.length} file${analysing.length === 1 ? "" : "s"}`}
                  pct={Math.round(analysing.reduce((s, j) => s + Number(j.progress || 0), 0) / analysing.length)}
                />
              )}
              {matching && analysing.length === 0 && <Progress label="Checking footage against the brief" />}
              {!matching && report && !reportCurrent && analysing.length === 0 && (
                <p className="rounded-xl bg-amber-50 px-4 py-2 text-sm text-amber-800">
                  The brief changed since this check. Press “Re-check against brief” to update.
                </p>
              )}
              {matchFailed && !matching && !reportCurrent && (
                <p className="rounded-xl bg-rose-50 px-4 py-2 text-sm text-rose-700">
                  Brief check failed: {friendlyJobError(matchFailed.error ?? "unknown error")}
                </p>
              )}

              {report && reportCurrent && report.missing.length > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
                  <div className="text-sm font-semibold text-amber-900">Missing from your brief</div>
                  <p className="mt-0.5 text-xs text-amber-800">
                    We couldn&apos;t find usable footage of these. Film them, or the reels will go without.
                  </p>
                  <ul className="mt-2 space-y-1 text-sm text-amber-900">
                    {report.missing.map((m) => (
                      <li key={m.id}>· {m.text}</li>
                    ))}
                  </ul>
                </div>
              )}
              {report && reportCurrent && report.must_haves.some((m) => m.found > 0) && (
                <div className="flex flex-wrap gap-2 text-xs">
                  {report.must_haves
                    .filter((m) => m.found > 0)
                    .map((m) => (
                      <span key={m.id} className="rounded-full bg-emerald-50 px-2.5 py-1 text-emerald-800 ring-1 ring-emerald-200">
                        ✓ {m.text} · {m.found}
                      </span>
                    ))}
                </div>
              )}

              <FootageBrowser
                segments={segments}
                mustHaveText={mustHaveText}
                categoryOrder={(report?.categories ?? []).map((c) => c.name)}
                matched={Boolean(report && reportCurrent)}
              />
            </Card>
          )}

        </div>

        <div className="space-y-6">
          <MusicCard
            projectId={project.id}
            tracks={tracks}
            trackId={project.music_track_id}
            beatSync={project.beat_sync ?? true}
            volume={Number(project.music_volume ?? 0.8)}
          />
          <CaptionsCard
            projectId={project.id}
            enabled={Boolean(project.captions)}
            style={project.caption_style ?? "bold"}
          />
          <BrandingCard
            projectId={project.id}
            enabled={project.branding ?? true}
            kit={kit}
            clientName={client?.name ?? "This client"}
          />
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

function Progress({ label, pct }: { label: string; pct?: number }) {
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs text-zinc-600">
        <span>{label}…</span>
        {pct != null && <span>{pct}%</span>}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100">
        <div
          className={`h-full rounded-full bg-zinc-900 transition-all ${pct == null ? "w-1/3 animate-pulse" : ""}`}
          style={pct != null ? { width: `${Math.max(3, pct)}%` } : undefined}
        />
      </div>
    </div>
  );
}
