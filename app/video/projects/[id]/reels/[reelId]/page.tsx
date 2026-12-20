import { notFound } from "next/navigation";
import {
  getBrandKit,
  getProject,
  listActiveJobs,
  listFailedJobs,
  listProjectAssets,
  listProjectReels,
  listProjectSegments,
  listStylePresets,
  listMusicTracks,
} from "@/lib/video/server";
import { friendlyJobError, hasRecipe } from "@/lib/video/types";
import AutoRefresh from "../../../../_components/AutoRefresh";
import ReelEditor from "./ReelEditor";

export const dynamic = "force-dynamic";

export default async function ReelEditorPage({ params }: { params: Promise<{ id: string; reelId: string }> }) {
  const { id, reelId } = await params;
  const project = await getProject(id);
  if (!project) notFound();

  const [assets, jobs, failedJobs, presets, tracks, kit] = await Promise.all([
    listProjectAssets(project.id),
    listActiveJobs(project.id),
    listFailedJobs(project.id),
    listStylePresets(true),
    listMusicTracks(project.client_id),
    getBrandKit(project.client_id),
  ]);
  const projectTrack = tracks.find((t) => t.id === project.music_track_id) ?? null;
  const music = {
    tracks: tracks
      .filter((t) => t.status !== "failed")
      .map((t) => ({ id: t.id, title: t.title, bpm: t.bpm, ready: t.status === "ready" })),
    projectTitle: projectTrack?.title ?? null,
    projectBeatSync: project.beat_sync ?? true,
  };
  const segments = await listProjectSegments(project.id, assets);
  const reels = await listProjectReels(project.id, assets, segments);
  const reelIndex = reels.findIndex((r) => r.id === reelId);
  if (reelIndex < 0) notFound();
  const reel = reels[reelIndex];

  // The reel's own style if it has one, else the project's.
  const styleId = reel.settings.style_id ?? project.style_preset_id ?? null;
  const preset = presets.find((p) => p.id === styleId) ?? null;
  const styleLook = {
    name: preset?.name ?? "Let AI choose",
    grade: preset?.grade ?? "natural",
    transition: preset?.transition ?? "cut",
  };
  const styleChoices = {
    current: styleId,
    projectStyleId: project.style_preset_id ?? null,
    options: presets
      .filter((p) => p.active && p.status === "approved")
      .map((p) => ({ id: p.id, name: p.name, writesStory: hasRecipe(p), trend: p.is_trend })),
  };

  // Other moments that could go in this reel, best fit first. Moments already
  // in another reel are labelled so nobody repeats a shot by accident.
  const inThisReel = new Set(reel.shots.map((s) => s.segment_id).filter(Boolean));
  const usedIn = new Map<string, string>();
  reels.forEach((r, i) => {
    if (r.id === reel.id) return;
    for (const s of r.shots) if (s.segment_id && !usedIn.has(s.segment_id)) usedIn.set(s.segment_id, `Reel ${i + 1}`);
  });
  const alternatives = segments
    .filter((s) => s.usable && !inThisReel.has(s.id) && !s.match?.avoid_hit)
    .map((s) => ({ ...s, usedIn: usedIn.get(s.id) ?? null }))
    .sort(
      (a, b) =>
        Number(Boolean(a.usedIn)) - Number(Boolean(b.usedIn)) ||
        (b.match?.relevance ?? 0) - (a.match?.relevance ?? 0) ||
        (b.score_interest ?? 0) - (a.score_interest ?? 0)
    );

  const pick = (kind: string) => {
    const j = jobs.find((x) => x.kind === kind && x.reel_id === reel.id);
    return j ? { kind: j.kind, status: j.status, progress: j.progress, message: j.message } : null;
  };
  const renderJob = pick("render");
  const editJob = pick("edit");
  const matteBusy = jobs.some((j) => j.kind === "matte" && j.reel_id === reel.id);
  const editFailed = failedJobs.find((j) => j.kind === "edit" && j.reel_id === reel.id);

  return (
    <div>
      <AutoRefresh active={Boolean(renderJob || editJob) || matteBusy || reel.status === "queued" || reel.status === "rendering"} />
      <ReelEditor
        projectId={project.id}
        projectName={project.name}
        reel={reel}
        reelIndex={reelIndex}
        alternatives={alternatives}
        styleLook={styleLook}
        styles={styleChoices}
        music={music}
        projectCaptions={{ enabled: Boolean(project.captions), style: project.caption_style ?? "bold" }}
        branding={{
          projectEnabled: project.branding ?? true,
          hasKit: kit.exists && Boolean(kit.logo_path || kit.primary_color || kit.accent_color || kit.font !== "classic" || (kit.end_card && kit.end_card_text.trim())),
          clientId: project.client_id,
          colours: [kit.primary_color, kit.accent_color].filter((c): c is string => Boolean(c)),
        }}
        renderJob={renderJob}
        editJob={editJob}
        editError={editFailed ? friendlyJobError(editFailed.error ?? "unknown error") : null}
      />
    </div>
  );
}
