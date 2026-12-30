"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import {
  CAPTION_STYLES,
  CAPTION_STYLE_LABEL,
  FIX_LABEL,
  GRADES,
  GRADE_LABEL,
  BACKGROUND_MODE_LABEL,
  ROLE_LABEL,
  TRANSITIONS,
  TRANSITION_LABEL,
  formatDuration,
  type BackgroundMode,
  type CaptionStyle,
  type Grade,
  type ReelView,
  type SegmentView,
  type ShotView,
  type Transition,
} from "@/lib/video/types";
import {
  addShot,
  aiEditReel,
  fixCaptions,
  moveShot,
  remakeReel,
  restyleReel,
  removeShot,
  replaceShot,
  saveReelBranding,
  saveReelCaptions,
  saveReelLook,
  saveReelMusic,
  saveShotBackground,
  trimShot,
  setReelSound,
  updateShot,
} from "../../../../actions";
import PostCaption from "../../../../_components/PostCaption";
import ShotTextEditor from "../../../../_components/ShotTextEditor";
import TextStylePanel from "../../../../_components/TextStylePanel";
import TurnedVideo from "../../../../_components/TurnedVideo";
import { Pill, inputCls, primaryBtn, secondaryBtn } from "../../../../_components/ui";
import { useDraft } from "../../../../_components/useDraft";
import { friendlyUploadError, uploadBackgroundImage, validateBackgroundImage } from "../../../../lib/uploadVideo";
import { PHONE_MAX, phoneSize } from "@/app/video/_components/phoneSize";

// A moment of a footage file to play in the preview pop-up.
type PreviewClip = { url: string; start: number; end: number; label: string; rotation: number };

type Job = { kind: string; status: string; progress: number; message: string | null } | null;

type Alt = SegmentView & { usedIn: string | null };
type BrandingChoice = { projectEnabled: boolean; hasKit: boolean; clientId: number; colours: string[] };
type StyleChoices = {
  current: string | null;
  projectStyleId: string | null;
  options: { id: string; name: string; writesStory: boolean; trend: boolean }[];
};

type Props = {
  projectId: string;
  projectName: string;
  reel: ReelView;
  reelIndex: number;
  alternatives: Alt[];
  styleLook: { name: string; grade: Grade; transition: Transition };
  styles: StyleChoices;
  music: MusicChoices;
  projectCaptions: { enabled: boolean; style: CaptionStyle };
  branding: BrandingChoice;
  renderJob: Job;
  editJob: Job;
  editError: string | null;
};

const EXAMPLES = [
  "Make it faster paced",
  "Replace the opening shot with something more striking",
  "Use more close-ups",
  "Make it shorter",
  "Make it feel more natural",
];

const ASPECT: Record<string, number> = { "9:16": 9 / 16, "1:1": 1, "16:9": 16 / 9 };

export default function ReelEditor(props: Props) {
  const { projectId, reel, alternatives, renderJob, editJob } = props;
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, string>>({}); // shot id → open panel
  const [preview, setPreview] = useState<PreviewClip | null>(null);
  const [adding, setAdding] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);

  const working = reel.status === "queued" || reel.status === "rendering" || Boolean(editJob);
  const outdated = Boolean(reel.play_url) && reel.status === "planned";
  const busy = pending || working;
  const dur = reel.shots.reduce((t, s) => t + (s.src_end_s - s.src_start_s), 0);

  function run(fn: () => Promise<{ ok: boolean; error?: string }>, after?: () => void) {
    start(async () => {
      setError(null);
      const r = await fn();
      if (!r.ok) setError(r.error ?? "Something went wrong");
      else after?.();
    });
  }

  const ai = useDraft<string>(`video-ai-edit:${reel.id}`, "");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href={`/video/projects/${projectId}`} className="text-xs font-medium uppercase tracking-wide text-zinc-500 hover:text-zinc-900">
            ← {props.projectName}
          </Link>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">
            Reel {props.reelIndex + 1}: {reel.title}
          </h1>
          <p className="mt-1 text-sm text-zinc-500">
            {Math.round(dur)}s{reel.target_duration_s ? ` of ${reel.target_duration_s}s` : ""} · {reel.shots.length} shots ·{" "}
            {reel.aspect_ratio}
            {reel.theme ? ` · ${reel.theme}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {reel.status === "ready" && <Pill tone="green">Ready</Pill>}
          {outdated && <Pill tone="amber">Changed since made</Pill>}
          {reel.status === "failed" && <Pill tone="red">Couldn&apos;t make</Pill>}
          {working && <Pill tone="blue">{editJob ? "AI is editing" : "Making"}</Pill>}
        </div>
      </div>

      {error && <p className="rounded-xl bg-rose-50 px-4 py-2 text-sm text-rose-700">{error}</p>}

      <div className={`grid gap-6 ${reel.aspect_ratio === "16:9" ? "lg:grid-cols-[minmax(0,640px),1fr]" : "lg:grid-cols-[minmax(0,390px),1fr]"}`}>
        {/* Player + make */}
        <div className="space-y-3">
          {reel.play_url ? (
            <PlayerOnce
              key={`${reel.id}:${reel.rendered_version}`}
              src={reel.play_url}
              poster={reel.poster_url}
              aspect={reel.aspect_ratio}
              dim={outdated}
            />
          ) : (
            <div
              className="flex items-center justify-center rounded-xl bg-zinc-100 text-center text-sm text-zinc-500"
              style={phoneSize(reel.aspect_ratio)}
            >
              Not made yet
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {!working && (
              <button className={primaryBtn} disabled={busy} onClick={() => run(() => remakeReel(reel.id))}>
                {!reel.play_url ? "Make this reel" : reel.status === "failed" ? "Try again" : outdated ? "Make again with changes" : "Make again"}
              </button>
            )}
            {reel.status === "ready" && !outdated && reel.download_url && (
              <a href={reel.download_url} className={secondaryBtn}>
                Download
              </a>
            )}
          </div>
          {renderJob && (
            <Progress label={renderJob.message ?? "Making"} pct={renderJob.status === "running" ? renderJob.progress : undefined} />
          )}
          {reel.status === "failed" && reel.error && <p className="max-w-60 text-xs text-rose-700">{reel.error}</p>}
        </div>

        {/* Tell the AI */}
        <div className="space-y-3 rounded-2xl border border-zinc-200 bg-white p-5">
          <label htmlFor="ai" className="block text-base font-semibold">
            Tell the AI what to change
          </label>
          <p className="text-xs text-zinc-500">Locked shots are never changed. The reel is made again automatically.</p>
          <textarea
            id="ai"
            className={inputCls}
            rows={3}
            maxLength={1000}
            placeholder="e.g. Make it faster and end on the people enjoying their food"
            value={ai.value}
            onChange={(e) => ai.set(e.target.value)}
            disabled={busy}
          />
          <div className="flex flex-wrap gap-1.5">
            {EXAMPLES.map((x) => (
              <button
                key={x}
                type="button"
                disabled={busy}
                onClick={() => ai.set(x)}
                className="rounded-full border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 hover:border-zinc-400 disabled:opacity-40"
              >
                {x}
              </button>
            ))}
          </div>
          <button
            className={primaryBtn}
            disabled={busy || ai.value.trim().length < 3}
            onClick={() => run(() => aiEditReel({ reelId: reel.id, instruction: ai.value }), ai.clear)}
          >
            {pending ? "Sending…" : "Make the change"}
          </button>
          {editJob && <Progress label={editJob.message ?? "The AI is re-cutting the reel"} pct={editJob.progress || undefined} />}
          {props.editError && !editJob && (
            <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">That change didn&apos;t work: {props.editError}</p>
          )}
          {reel.settings.last_edit_summary && !editJob && (
            <p className="text-xs text-zinc-600">
              <span className="font-medium">Last change</span>
              {reel.settings.last_instruction ? ` (“${reel.settings.last_instruction}”)` : ""}: {reel.settings.last_edit_summary}
            </p>
          )}
        </div>
      </div>

      <StylePanel reel={reel} styles={props.styles} busy={busy} run={run} />
      <ShotTextEditor reel={reel} busy={busy} />
      <TextStylePanel reel={reel} busy={busy} />
      <PostCaption caption={reel.settings.post_caption} hashtags={reel.settings.hashtags} />
      <LookPanel reel={reel} styleLook={props.styleLook} busy={busy} run={run} />
      <MusicPanel reel={reel} music={props.music} busy={busy} run={run} />
      <CaptionsPanel reel={reel} project={props.projectCaptions} busy={busy} run={run} />
      <BrandingPanel reel={reel} branding={props.branding} busy={busy} run={run} />

      {/* Shots */}
      <div className="space-y-2">
        <div className="flex items-baseline justify-between">
          <h2 className="text-base font-semibold">Shots</h2>
          <span className="text-xs text-zinc-500">Drag to reorder · lock the shots you&apos;re happy with</span>
        </div>
        <ReelSoundBar reel={reel} busy={busy || working} run={run} />
        <ol className="space-y-2">
          {reel.shots.map((s, i) => (
            <li
              key={s.id}
              draggable={!busy}
              onDragStart={() => setDragId(s.id)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (dragId && dragId !== s.id) run(() => moveShot(dragId, i));
                setDragId(null);
              }}
              className={`rounded-xl border bg-white p-3 ${s.locked ? "border-emerald-300" : "border-zinc-200"} ${dragId === s.id ? "opacity-50" : ""}`}
            >
              <ShotRow
                shot={s}
                index={i}
                count={reel.shots.length}
                busy={busy}
                openPanel={open[s.id] ?? null}
                setPanel={(p) => setOpen((o) => ({ ...o, [s.id]: o[s.id] === p ? "" : p }))}
                onPlay={() =>
                  s.preview_url &&
                  setPreview({
                    url: s.preview_url,
                    start: s.src_start_s,
                    end: s.src_end_s,
                    label: `${s.filename}`,
                    rotation: s.rotation,
                  })
                }
                run={run}
              />
              {open[s.id] === "trim" && <TrimPanel shot={s} busy={busy} run={run} onPreview={setPreview} close={() => setOpen((o) => ({ ...o, [s.id]: "" }))} />}
              {open[s.id] === "replace" && (
                <Picker
                  alternatives={alternatives}
                  busy={busy}
                  onPick={(segId) => run(() => replaceShot(s.id, segId), () => setOpen((o) => ({ ...o, [s.id]: "" })))}
                  onPreview={setPreview}
                  verb="Use this instead"
                />
              )}
              {open[s.id] === "framing" && (
                <FramingPanel shot={s} aspect={reel.aspect_ratio} busy={busy} run={run} close={() => setOpen((o) => ({ ...o, [s.id]: "" }))} />
              )}
              {open[s.id] === "sound" && (
                <SoundPanel shot={s} busy={busy} run={run} close={() => setOpen((o) => ({ ...o, [s.id]: "" }))} />
              )}
              {open[s.id] === "background" && (
                <BackgroundPanel
                  shot={s}
                  reelOutdated={outdated || reel.status === "planned"}
                  onMakeReel={() => run(() => remakeReel(reel.id))}
                  shotCount={reel.shots.length}
                  clientId={props.branding.clientId}
                  brandColours={props.branding.colours}
                  busy={busy}
                  run={run}
                  close={() => setOpen((o) => ({ ...o, [s.id]: "" }))}
                />
              )}
            </li>
          ))}
        </ol>
        {adding ? (
          <div className="rounded-xl border border-zinc-200 bg-white p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-medium">Add a shot at the end</span>
              <button className="text-xs text-zinc-500 underline" onClick={() => setAdding(false)}>
                Close
              </button>
            </div>
            <Picker
              alternatives={alternatives}
              busy={busy}
              onPick={(segId) => run(() => addShot(reel.id, segId), () => setAdding(false))}
              onPreview={setPreview}
              verb="Add"
            />
          </div>
        ) : (
          <button className={secondaryBtn} disabled={busy} onClick={() => setAdding(true)}>
            + Add a shot
          </button>
        )}
      </div>

      {preview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setPreview(null)}
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
            <TurnedVideo
              rotation={preview.rotation}
              key={`${preview.url}${preview.start}${preview.end}`}
              src={`${preview.url}#t=${preview.start.toFixed(2)},${preview.end.toFixed(2)}`}
              controls
              autoPlay
              playsInline
              className="max-h-[80vh] w-full rounded-xl bg-black"
            />
            <div className="mt-2 flex items-center justify-between gap-4 text-sm text-white">
              <span className="truncate">
                {preview.label} · {formatDuration(preview.start)}–{formatDuration(preview.end)} (
                {(preview.end - preview.start).toFixed(1)}s)
              </span>
              <button className="underline" onClick={() => setPreview(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

type Run = (fn: () => Promise<{ ok: boolean; error?: string }>, after?: () => void) => void;

function ShotRow({
  shot: s,
  index,
  count,
  busy,
  openPanel,
  setPanel,
  onPlay,
  run,
}: {
  shot: ShotView;
  index: number;
  count: number;
  busy: boolean;
  openPanel: string | null;
  setPanel: (p: string) => void;
  onPlay: () => void;
  run: Run;
}) {
  const fixes = Object.keys(s.enhance).filter((k) => s.enhance[k]);
  const muted = s.audio.keep === false || !s.has_audio;
  const tab = (key: string, label: string) => (
    <button
      type="button"
      disabled={busy || s.locked}
      onClick={() => setPanel(key)}
      className={`rounded-lg px-2 py-1 text-xs disabled:opacity-40 ${openPanel === key ? "bg-zinc-900 text-white" : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200"}`}
    >
      {label}
    </button>
  );
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span className="w-5 cursor-grab text-center text-sm text-zinc-400" title="Drag to reorder">
        {index + 1}
      </span>
      <button type="button" className="relative h-14 w-24 shrink-0 overflow-hidden rounded-lg bg-zinc-100" onClick={onPlay} disabled={!s.preview_url}>
        {s.thumbnail_url && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={s.thumbnail_url} alt="" className="h-full w-full object-cover" />
        )}
        <span className="absolute bottom-0.5 right-0.5 rounded bg-black/70 px-1 text-[10px] text-white">
          {(s.src_end_s - s.src_start_s).toFixed(1)}s
        </span>
      </button>
      <div className="min-w-0 flex-1">
        <p className="line-clamp-1 text-sm text-zinc-800" title={s.description ?? undefined}>
          {s.role && ROLE_LABEL[s.role] ? <span className="font-medium">{ROLE_LABEL[s.role]} · </span> : null}
          {s.description ?? "Shot"}
        </p>
        <p className="text-xs text-zinc-500">
          {s.filename} · {formatDuration(s.src_start_s)}–{formatDuration(s.src_end_s)}
          {muted ? " · muted" : s.audio.gain != null && s.audio.gain !== 1 ? ` · sound ${Math.round(s.audio.gain * 100)}%` : ""}
          {fixes.length ? ` · ${fixes.map((f) => FIX_LABEL[f]?.replace("can ", "") ?? f).join(", ")}` : ""}
          {s.crop.auto === false ? " · framing set" : ""}
          {s.background ? ` · background: ${BACKGROUND_MODE_LABEL[s.background.mode].toLowerCase()}` : ""}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {tab("trim", "Trim")}
        {tab("replace", "Replace")}
        {tab("framing", "Framing")}
        {tab("sound", "Sound & fixes")}
        {tab("background", "Background")}
        <button
          className="rounded-lg px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-100 disabled:opacity-30"
          disabled={busy || index === 0}
          aria-label="Move up"
          onClick={() => run(() => moveShot(s.id, index - 1))}
        >
          ↑
        </button>
        <button
          className="rounded-lg px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-100 disabled:opacity-30"
          disabled={busy || index === count - 1}
          aria-label="Move down"
          onClick={() => run(() => moveShot(s.id, index + 1))}
        >
          ↓
        </button>
        <button
          className={`rounded-lg px-2 py-1 text-xs disabled:opacity-40 ${s.locked ? "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200" : "text-zinc-600 hover:bg-zinc-100"}`}
          disabled={busy}
          onClick={() => run(() => updateShot({ decisionId: s.id, locked: !s.locked }))}
          title={s.locked ? "Approved: the AI won't change this shot" : "Lock this shot so the AI won't change it"}
        >
          {s.locked ? "🔒 Locked" : "Lock"}
        </button>
        <button
          className="rounded-lg px-2 py-1 text-xs text-zinc-400 hover:text-rose-600 disabled:opacity-30"
          disabled={busy || s.locked || count <= 1}
          onClick={() => run(() => removeShot(s.id))}
        >
          Remove
        </button>
      </div>
    </div>
  );
}

function TrimPanel({
  shot: s,
  busy,
  run,
  onPreview,
  close,
}: {
  shot: ShotView;
  busy: boolean;
  run: Run;
  onPreview: (p: PreviewClip) => void;
  close: () => void;
}) {
  const max = s.asset_duration_s ?? s.src_end_s + 10;
  const draft = useDraft(`video-trim:${s.id}`, { start: s.src_start_s, end: s.src_end_s });
  const { start, end } = draft.value;
  const lo = Math.max(0, Math.min(start, s.src_start_s) - 10);
  const hi = Math.min(max, Math.max(end, s.src_end_s) + 10);
  const set = (k: "start" | "end", v: number) => draft.set({ ...draft.value, [k]: Math.round(v * 10) / 10 });
  return (
    <div className="mt-3 space-y-3 border-t border-zinc-100 pt-3">
      {draft.restored && <p className="text-xs text-amber-700">Restored your unsaved trim.</p>}
      {(["start", "end"] as const).map((k) => (
        <label key={k} className="flex items-center gap-3 text-sm">
          <span className="w-10 text-zinc-500">{k === "start" ? "From" : "To"}</span>
          <input
            type="range"
            min={lo}
            max={hi}
            step={0.1}
            value={draft.value[k]}
            onChange={(e) => set(k, Number(e.target.value))}
            className="flex-1"
          />
          <input
            type="number"
            min={0}
            max={max}
            step={0.1}
            value={draft.value[k]}
            onChange={(e) => set(k, Number(e.target.value))}
            className={`${inputCls} w-24`}
          />
        </label>
      ))}
      <p className="text-xs text-zinc-500">
        {(end - start).toFixed(1)}s from {s.filename} (the file is {formatDuration(max)} long)
      </p>
      <div className="flex gap-2">
        <button
          className={secondaryBtn}
          disabled={!s.preview_url || end <= start}
          onClick={() => s.preview_url && onPreview({ url: s.preview_url, start, end, label: s.filename, rotation: s.rotation })}
        >
          Preview
        </button>
        <button
          className={primaryBtn}
          disabled={busy || !draft.dirty || end - start < 0.5}
          onClick={() => run(() => trimShot({ decisionId: s.id, startS: start, endS: end }), () => {
            draft.clear();
            close();
          })}
        >
          Save trim
        </button>
        <button className="text-sm text-zinc-500 underline" onClick={() => { draft.clear(); close(); }}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function Picker({
  alternatives,
  busy,
  onPick,
  onPreview,
  verb,
}: {
  alternatives: Alt[];
  busy: boolean;
  onPick: (segmentId: string) => void;
  onPreview: (p: PreviewClip) => void;
  verb: string;
}) {
  const [all, setAll] = useState(false);
  const list = alternatives.filter((a) => all || !a.usedIn).slice(0, all ? 120 : 24);
  if (alternatives.length === 0) return <p className="mt-3 text-sm text-zinc-500">No other usable moments in this footage.</p>;
  return (
    <div className="mt-3 space-y-2 border-t border-zinc-100 pt-3">
      <label className="flex items-center gap-2 text-xs text-zinc-600">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
        Include moments already used in other reels
      </label>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {list.map((a) => (
          <div key={a.id} className="overflow-hidden rounded-lg border border-zinc-200">
            <button
              type="button"
              className="relative block aspect-video w-full bg-zinc-100"
              onClick={() => a.preview_url && onPreview({ url: a.preview_url, start: a.start_s, end: a.end_s, label: a.filename, rotation: a.rotation })}
            >
              {a.thumbnail_url && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={a.thumbnail_url} alt="" loading="lazy" className="h-full w-full object-cover" />
              )}
              <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 text-[10px] text-white">
                {(a.end_s - a.start_s).toFixed(1)}s
              </span>
            </button>
            <div className="space-y-1 p-2">
              <p className="line-clamp-2 text-xs text-zinc-700">{a.description ?? "Moment"}</p>
              <div className="flex flex-wrap gap-1">
                {a.match && <Pill tone={a.match.relevance >= 0.5 ? "green" : "grey"}>Fit {Math.round(a.match.relevance * 100)}%</Pill>}
                {a.usedIn && <Pill tone="amber">In {a.usedIn}</Pill>}
              </div>
              <button className="text-xs font-medium text-zinc-900 underline disabled:opacity-40" disabled={busy} onClick={() => onPick(a.id)}>
                {verb}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Where the reel's frame sits on the source picture, for the chosen aspect.
function cropBox(srcW: number, srcH: number, aspect: string, cx: number, cy: number, zoom: number) {
  const target = ASPECT[aspect] ?? 9 / 16;
  const srcAr = srcW / srcH;
  let w: number;
  let h: number;
  if (srcAr > target) {
    h = 1 / zoom;
    w = (srcH / zoom) * target / srcW;
  } else {
    w = 1 / zoom;
    h = (srcW / zoom) / target / srcH;
  }
  w = Math.min(1, w);
  h = Math.min(1, h);
  return {
    x: Math.max(0, Math.min(1 - w, cx - w / 2)),
    y: Math.max(0, Math.min(1 - h, cy - h / 2)),
    w,
    h,
  };
}

function FramingPanel({
  shot: s,
  aspect,
  busy,
  run,
  close,
}: {
  shot: ShotView;
  aspect: string;
  busy: boolean;
  run: Run;
  close: () => void;
}) {
  const saved = { cx: s.crop.cx0 ?? 0.5, cy: s.crop.cy0 ?? 0.5, zoom: s.crop.zoom ?? 1 };
  const draft = useDraft(`video-framing:${s.id}`, saved);
  const { cx, cy, zoom } = draft.value;
  const srcW = s.src_w ?? 1920;
  const srcH = s.src_h ?? 1080;
  const box = cropBox(srcW, srcH, aspect, cx, cy, zoom);
  const auto = s.crop.auto !== false;
  return (
    <div className="mt-3 flex flex-wrap gap-4 border-t border-zinc-100 pt-3">
      <div className="relative w-72 overflow-hidden rounded-lg bg-black" style={{ aspectRatio: srcW / srcH }}>
        {s.thumbnail_url && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={s.thumbnail_url} alt="" className="h-full w-full object-cover opacity-60" />
        )}
        <div
          className="absolute border-2 border-white shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]"
          style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }}
        />
      </div>
      <div className="min-w-56 flex-1 space-y-2 text-sm">
        {draft.restored && <p className="text-xs text-amber-700">Restored your unsaved framing.</p>}
        <p className="text-xs text-zinc-500">
          {auto ? "Framed automatically around the subject." : "Framing set by hand."} The box is what the {aspect} reel shows.
        </p>
        {[
          ["Left ↔ right", "cx", 0, 1, 0.01],
          ["Up ↕ down", "cy", 0, 1, 0.01],
          ["Zoom", "zoom", 1, 2, 0.05],
        ].map(([label, k, min, max, step]) => (
          <label key={k as string} className="flex items-center gap-3">
            <span className="w-24 text-zinc-500">{label}</span>
            <input
              type="range"
              min={min as number}
              max={max as number}
              step={step as number}
              value={draft.value[k as "cx" | "cy" | "zoom"]}
              onChange={(e) => draft.set({ ...draft.value, [k as string]: Number(e.target.value) })}
              className="flex-1"
            />
          </label>
        ))}
        <div className="flex flex-wrap gap-2 pt-1">
          <button
            className={primaryBtn}
            disabled={busy || !draft.dirty}
            onClick={() => run(() => updateShot({ decisionId: s.id, framing: { cx, cy, zoom } }), () => {
              draft.clear();
              close();
            })}
          >
            Save framing
          </button>
          {!auto && (
            <button
              className={secondaryBtn}
              disabled={busy}
              onClick={() => run(() => updateShot({ decisionId: s.id, autoFraming: true }), () => {
                draft.clear();
                close();
              })}
            >
              Back to automatic
            </button>
          )}
          <button className="text-sm text-zinc-500 underline" onClick={() => { draft.clear(); close(); }}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function SoundPanel({ shot: s, busy, run, close }: { shot: ShotView; busy: boolean; run: Run; close: () => void }) {
  const saved = {
    keep: s.audio.keep !== false,
    gain: s.audio.gain ?? 1,
    stabilise: Boolean(s.enhance.stabilise),
    brighten: Boolean(s.enhance.brighten),
    sharpen: Boolean(s.enhance.sharpen),
  };
  const draft = useDraft(`video-sound:${s.id}`, saved);
  const v = draft.value;
  return (
    <div className="mt-3 space-y-3 border-t border-zinc-100 pt-3 text-sm">
      {draft.restored && <p className="text-xs text-amber-700">Restored your unsaved changes.</p>}
      {s.has_audio ? (
        <div className="flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={v.keep} onChange={(e) => draft.set({ ...v, keep: e.target.checked })} />
            Keep this shot&apos;s sound
          </label>
          <label className="flex flex-1 items-center gap-3">
            <span className="text-zinc-500">Volume</span>
            <input
              type="range"
              min={0}
              max={2}
              step={0.05}
              value={v.gain}
              disabled={!v.keep}
              onChange={(e) => draft.set({ ...v, gain: Number(e.target.value) })}
              className="flex-1"
            />
            <span className="w-12 text-right text-zinc-600">{Math.round(v.gain * 100)}%</span>
          </label>
        </div>
      ) : (
        <p className="text-xs text-zinc-500">This file has no sound.</p>
      )}
      <div className="flex flex-wrap gap-4">
        {(["stabilise", "brighten", "sharpen"] as const).map((f) => (
          <label key={f} className="flex items-center gap-2 capitalize">
            <input type="checkbox" checked={v[f]} onChange={(e) => draft.set({ ...v, [f]: e.target.checked })} />
            {f === "stabilise" ? "Steady shaky footage" : f === "brighten" ? "Brighten" : "Sharpen"}
          </label>
        ))}
      </div>
      <div className="flex gap-2">
        <button
          className={primaryBtn}
          disabled={busy || !draft.dirty}
          onClick={() =>
            run(
              () =>
                updateShot({
                  decisionId: s.id,
                  audio: { keep: v.keep, gain: v.gain },
                  enhance: { stabilise: v.stabilise, brighten: v.brighten, sharpen: v.sharpen },
                }),
              () => {
                draft.clear();
                close();
              }
            )
          }
        >
          Save
        </button>
        <button className="text-sm text-zinc-500 underline" onClick={() => { draft.clear(); close(); }}>
          Cancel
        </button>
        {draft.dirty && <span className="self-center text-base text-amber-700">Not saved yet: press Save to use this.</span>}
      </div>
    </div>
  );
}

const BG_SWATCHES = ["#FFFFFF", "#000000", "#F4F1EA", "#1F2937", "#2563EB", "#16A34A", "#F59E0B", "#E11D48"];

type BgDraft = { mode: "none" | BackgroundMode; colour: string; image_path: string; keep: number | null };

// Remove the shot's background and put something else behind the subject.
// The AI cut-out only runs when "Show me" is pressed; once it's made, trying
// another colour or picture is quick.
function BackgroundPanel({
  shot: s,
  reelOutdated,
  onMakeReel,
  shotCount,
  clientId,
  brandColours,
  busy,
  run,
  close,
}: {
  shot: ShotView;
  reelOutdated: boolean;
  onMakeReel: () => void;
  shotCount: number;
  clientId: number;
  brandColours: string[];
  busy: boolean;
  run: Run;
  close: () => void;
}) {
  const bg = s.background;
  const saved: BgDraft = {
    mode: bg?.mode ?? "none",
    colour: bg?.colour ?? brandColours[0] ?? "#FFFFFF",
    image_path: bg?.image_path ?? "",
    keep: bg?.keep_below ?? null,
  };
  const draft = useDraft<BgDraft>(`video-background:${s.id}`, saved);
  const v = draft.value;
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [localUrl, setLocalUrl] = useState<{ path: string; url: string } | null>(null);
  const pictureUrl =
    localUrl && localUrl.path === v.image_path ? localUrl.url : bg?.image_path === v.image_path ? bg?.image_url ?? null : null;
  const swatches = Array.from(new Set([...brandColours.map((c) => c.toUpperCase()), ...BG_SWATCHES]));
  const cutting = Boolean(bg) && (bg!.status === "working" || (!bg!.preview_current && bg!.status !== "failed"));
  const ready = !draft.dirty && Boolean(bg?.preview_current && bg?.preview_url);
  const canSave = v.mode !== "image" || Boolean(v.image_path);

  async function pick(file: File | undefined) {
    if (!file) return;
    const bad = validateBackgroundImage(file);
    if (bad) return setUploadError(bad);
    setUploadError(null);
    setUploading(true);
    try {
      const path = await uploadBackgroundImage(file, clientId);
      setLocalUrl({ path, url: URL.createObjectURL(file) });
      draft.set({ ...v, mode: "image", image_path: path });
    } catch (err) {
      setUploadError(friendlyUploadError(err));
    } finally {
      setUploading(false);
    }
  }

  function save(applyToAll: boolean) {
    const keep = v.keep != null ? { keep_below: v.keep } : {};
    const background =
      v.mode === "none"
        ? null
        : v.mode === "colour"
          ? { mode: v.mode, colour: v.colour, ...keep }
          : v.mode === "image"
            ? { mode: v.mode, image_path: v.image_path, ...keep }
            : { mode: v.mode, ...keep };
    run(() => saveShotBackground({ decisionId: s.id, background, applyToAll }), () => {
      draft.clear();
      if (v.mode === "none") close();
    });
  }

  const choice = (mode: BgDraft["mode"], label: string) => (
    <button
      type="button"
      onClick={() => draft.set({ ...v, mode })}
      className={`rounded-lg px-3 py-2 text-base ${v.mode === mode ? "bg-zinc-900 text-white" : "bg-zinc-100 text-zinc-800 hover:bg-zinc-200"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="mt-3 space-y-4 border-t border-zinc-100 pt-3 text-base">
      {draft.restored && <p className="text-sm text-amber-700">Restored your unsaved changes.</p>}
      <div className="flex flex-wrap gap-2">
        {choice("none", "Keep original")}
        {choice("blur", BACKGROUND_MODE_LABEL.blur)}
        {choice("colour", BACKGROUND_MODE_LABEL.colour)}
        {choice("image", BACKGROUND_MODE_LABEL.image)}
      </div>

      {v.mode === "blur" && <p className="text-zinc-600">The subject stays sharp and everything behind them is softly blurred.</p>}

      {v.mode === "colour" && (
        <div className="flex flex-wrap items-center gap-2">
          {swatches.map((c) => (
            <button
              key={c}
              type="button"
              title={brandColours.map((b) => b.toUpperCase()).includes(c) ? `${c} (brand colour)` : c}
              aria-label={c}
              onClick={() => draft.set({ ...v, colour: c })}
              className={`h-9 w-9 rounded-full border ${v.colour.toUpperCase() === c ? "ring-2 ring-zinc-900 ring-offset-2" : "border-zinc-300"}`}
              style={{ background: c }}
            />
          ))}
          <label className="ml-2 flex items-center gap-2 text-zinc-600">
            Any colour
            <input
              type="color"
              value={v.colour}
              onChange={(e) => draft.set({ ...v, colour: e.target.value.toUpperCase() })}
              className="h-9 w-12 cursor-pointer rounded border border-zinc-300"
            />
          </label>
        </div>
      )}

      {v.mode === "image" && (
        <div className="flex flex-wrap items-center gap-4">
          {pictureUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={pictureUrl} alt="Background picture" className="h-24 w-24 rounded-lg object-cover ring-1 ring-zinc-200" />
          ) : v.image_path ? (
            <span className="text-zinc-600">Picture chosen</span>
          ) : null}
          <label className={`${secondaryBtn} cursor-pointer`}>
            {uploading ? "Uploading…" : v.image_path ? "Choose another picture" : "Choose a picture"}
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="hidden"
              disabled={uploading}
              onChange={(e) => {
                void pick(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </label>
          {uploadError && <p className="text-rose-600">{uploadError}</p>}
        </div>
      )}

      {v.mode !== "none" && (
        <KeepLine
          value={v.keep}
          onChange={(keep) => draft.set({ ...v, keep })}
          frameUrl={bg?.preview_url ?? (s.rotation ? null : s.thumbnail_url)}
        />
      )}

      {bg && !draft.dirty && (
        <div className="rounded-xl bg-zinc-50 p-3">
          {bg.status === "failed" ? (
            <p className="text-rose-700">Couldn&apos;t cut out the background: {bg.error ?? "unknown error"}. Try again, or pick a clearer shot.</p>
          ) : cutting ? (
            <p className="animate-pulse text-zinc-700">Cutting out the subject… this takes about a minute. The page updates by itself.</p>
          ) : ready ? (
            <div className="space-y-2">
              <p className="text-zinc-700">Preview of this shot:</p>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={bg.preview_url!} alt="Background preview" className="h-auto w-auto rounded-lg ring-1 ring-zinc-200" style={PHONE_MAX} />
              {reelOutdated ? (
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <button className={primaryBtn} disabled={busy} onClick={onMakeReel}>
                    Put it in the reel
                  </button>
                  <span className="text-zinc-600">Makes the reel again with this background (and any other changes).</span>
                </div>
              ) : (
                <p className="text-zinc-600">The reel has this background (or is being made with it now).</p>
              )}
            </div>
          ) : null}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button className={primaryBtn} disabled={busy || uploading || !canSave || (!draft.dirty && v.mode === saved.mode && bg?.status !== "failed")} onClick={() => save(false)}>
          {v.mode === "none" ? "Put the original back" : "Show me"}
        </button>
        {shotCount > 1 && (
          <button className={secondaryBtn} disabled={busy || uploading || !canSave} onClick={() => save(true)}>
            Apply to all shots
          </button>
        )}
        {draft.dirty && (
          <button className="text-base text-zinc-500 underline" onClick={() => draft.clear()}>
            Undo
          </button>
        )}
        <button className="text-base text-zinc-500 underline" onClick={() => { draft.clear(); close(); }}>
          Close
        </button>
      </div>
      <p className="text-sm text-zinc-500">
        Works best when the person or product stands out clearly. Locked shots are skipped by &quot;Apply to all shots&quot;.
      </p>
    </div>
  );
}

// "Keep the table": everything below a line you drag stays as it was, and
// only what's above it (behind the subject) is replaced. Soft edge.
function KeepLine({
  value,
  onChange,
  frameUrl,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  frameUrl: string | null;
}) {
  const [dragging, setDragging] = useState(false);
  const on = value != null;
  const line = value ?? 0.65;
  const at = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    onChange(Math.round(Math.min(0.95, Math.max(0.05, (e.clientY - r.top) / r.height)) * 1000) / 1000);
  };
  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 p-3">
      <label className="flex items-center gap-3">
        <input type="checkbox" className="h-5 w-5" checked={on} onChange={(e) => onChange(e.target.checked ? 0.65 : null)} />
        <span>
          <span className="font-medium">Keep the table</span>
          <span className="text-zinc-600"> (or counter, floor…): only change what&apos;s behind, above a line</span>
        </span>
      </label>
      {on && (
        <div className="flex flex-wrap items-start gap-4">
          <div
            className="relative w-64 cursor-ns-resize touch-none select-none overflow-hidden rounded-lg bg-zinc-200"
            style={{ aspectRatio: frameUrl ? undefined : "9 / 16" }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragging(true);
              at(e);
            }}
            onPointerMove={(e) => dragging && at(e)}
            onPointerUp={() => setDragging(false)}
            onPointerCancel={() => setDragging(false)}
          >
            {frameUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={frameUrl} alt="" draggable={false} className="block w-full" />
            )}
            <div className="absolute inset-x-0 top-0 bg-rose-500/25" style={{ height: `${line * 100}%` }}>
              <span className="absolute left-2 top-2 rounded bg-black/60 px-2 py-0.5 text-sm text-white">Changed</span>
            </div>
            <div className="absolute inset-x-0 bottom-0 bg-emerald-500/20" style={{ top: `${line * 100}%` }}>
              <span className="absolute bottom-2 left-2 rounded bg-black/60 px-2 py-0.5 text-sm text-white">Kept</span>
            </div>
            <div className="absolute inset-x-0 h-1 -translate-y-1/2 bg-white shadow ring-1 ring-zinc-900" style={{ top: `${line * 100}%` }}>
              <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white px-2 text-sm leading-5 ring-1 ring-zinc-900">
                ⇕
              </span>
            </div>
          </div>
          <div className="max-w-xs space-y-2 text-zinc-700">
            <p>Drag the line to the top edge of the table. Everything below it stays exactly as filmed; the edge is blended softly.</p>
            <input
              type="range"
              min={0.05}
              max={0.95}
              step={0.01}
              value={line}
              onChange={(e) => onChange(Number(e.target.value))}
              className="w-full"
              aria-label="Keep line height"
            />
            {!frameUrl && <p className="text-sm text-zinc-500">Press &quot;Show me&quot; to see the line on this shot.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

// Give this reel its own style: the AI rebuilds its story and words in that
// style and the reel is made again. Locked shots stay as they are.
function StylePanel({ reel, styles, busy, run }: { reel: ReelView; styles: StyleChoices; busy: boolean; run: Run }) {
  const select = "rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-sm disabled:opacity-50";
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-2xl border border-zinc-200 bg-white px-5 py-4">
      <span className="text-base font-semibold">Style</span>
      <select
        className={select}
        disabled={busy}
        value={styles.current ?? ""}
        onChange={(e) => {
          const id = e.target.value;
          if (!id || id === styles.current) return;
          const name = styles.options.find((o) => o.id === id)?.name ?? "this style";
          if (!confirm(`Rebuild this reel as "${name}"? The AI rewrites its story, on-screen text and post caption, then makes it again. Locked shots stay.`)) {
            e.target.value = styles.current ?? "";
            return;
          }
          run(() => restyleReel(reel.id, id));
        }}
      >
        {!styles.current && <option value="">Let AI choose</option>}
        {styles.options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
            {o.id === styles.projectStyleId ? " (project)" : ""}
            {o.trend ? " · trend" : ""}
          </option>
        ))}
      </select>
      <span className="text-xs text-zinc-500">
        {styles.options.find((o) => o.id === styles.current)?.writesStory
          ? "This style writes the hook, on-screen story and post caption."
          : "Pick a trend style to have the AI write the hook, story and caption."}
      </span>
    </div>
  );
}

function LookPanel({
  reel,
  styleLook,
  busy,
  run,
}: {
  reel: ReelView;
  styleLook: { name: string; grade: Grade; transition: Transition };
  busy: boolean;
  run: Run;
}) {
  const own = reel.settings.look ?? {};
  const save = (grade: Grade | null, transition: Transition | null) =>
    run(() => saveReelLook({ reelId: reel.id, grade, transition }));
  const select = "rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-sm disabled:opacity-50";
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-2xl border border-zinc-200 bg-white px-5 py-4">
      <span className="text-base font-semibold">Look</span>
      <label className="flex items-center gap-2 text-sm">
        <span className="text-zinc-500">Colour</span>
        <select
          className={select}
          disabled={busy}
          value={own.grade ?? ""}
          onChange={(e) => save((e.target.value || null) as Grade | null, own.transition ?? null)}
        >
          <option value="">As the style ({GRADE_LABEL[styleLook.grade]})</option>
          {GRADES.map((g) => (
            <option key={g} value={g}>
              {GRADE_LABEL[g]}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2 text-sm">
        <span className="text-zinc-500">Between shots</span>
        <select
          className={select}
          disabled={busy}
          value={own.transition ?? ""}
          onChange={(e) => save(own.grade ?? null, (e.target.value || null) as Transition | null)}
        >
          <option value="">As the style ({TRANSITION_LABEL[styleLook.transition]})</option>
          {TRANSITIONS.map((t) => (
            <option key={t} value={t}>
              {TRANSITION_LABEL[t]}
            </option>
          ))}
        </select>
      </label>
      <span className="text-xs text-zinc-500">
        Style: {styleLook.name}
      </span>
    </div>
  );
}

function CaptionsPanel({
  reel,
  project,
  busy,
  run,
}: {
  reel: ReelView;
  project: { enabled: boolean; style: CaptionStyle };
  busy: boolean;
  run: Run;
}) {
  const own = reel.settings.captions ?? {};
  const on = own.enabled ?? project.enabled;
  const style = own.style ?? project.style;
  const value = own.enabled === false ? "off" : own.enabled === true ? own.style ?? project.style : "";
  const lines = reel.settings.caption_lines ?? [];
  const saved = Object.fromEntries(lines.map((l, i) => [i, l.text])) as Record<number, string>;
  // Unsaved corrections survive a refresh; tied to the made version they belong to.
  const draft = useDraft<Record<number, string>>(`video-captions:${reel.id}:${reel.rendered_version ?? 0}`, saved);
  const changed = lines.map((l, i) => ({ index: i, text: (draft.value[i] ?? l.text).trim() })).filter(
    (e) => e.text !== lines[e.index].text
  );
  const select = "rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-sm disabled:opacity-50";

  const choose = (v: string) => {
    if (v === "") return run(() => saveReelCaptions({ reelId: reel.id, enabled: null, style: null }));
    if (v === "off") return run(() => saveReelCaptions({ reelId: reel.id, enabled: false, style: null }));
    return run(() => saveReelCaptions({ reelId: reel.id, enabled: true, style: v as CaptionStyle }));
  };

  return (
    <div className="space-y-3 rounded-2xl border border-zinc-200 bg-white px-5 py-4">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <span className="text-base font-semibold">Captions</span>
        <select className={select} disabled={busy} value={value} onChange={(e) => choose(e.target.value)}>
          <option value="">
            As the project ({project.enabled ? CAPTION_STYLE_LABEL[project.style] : "off"})
          </option>
          <option value="off">Off</option>
          {CAPTION_STYLES.map((s) => (
            <option key={s} value={s}>
              {CAPTION_STYLE_LABEL[s]}
            </option>
          ))}
        </select>
        {reel.captions_url && (
          <a href={reel.captions_url} className="text-xs text-zinc-600 underline">
            Download captions file (.srt)
          </a>
        )}
      </div>
      {on && lines.length === 0 && (
        <p className="text-xs text-zinc-500">
          {reel.settings.captions_used
            ? "No speech was found in the shots that keep their sound."
            : `Captions (${CAPTION_STYLE_LABEL[style]}) appear once the reel is made. You can fix any wrong words here then.`}
        </p>
      )}
      {lines.length > 0 && (
        <div className="space-y-2">
          {draft.restored && <p className="text-xs text-amber-700">Restored your unsaved caption fixes.</p>}
          <ol className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
            {lines.map((l, i) => (
              <li key={i} className="flex items-center gap-2">
                <span className="w-12 shrink-0 text-right text-xs tabular-nums text-zinc-400">{l.start.toFixed(1)}s</span>
                <input
                  className={`${inputCls} py-1.5`}
                  value={draft.value[i] ?? l.text}
                  maxLength={200}
                  disabled={busy}
                  onChange={(e) => draft.set({ ...draft.value, [i]: e.target.value })}
                />
              </li>
            ))}
          </ol>
          <div className="flex items-center gap-3">
            <button
              className={primaryBtn}
              disabled={busy || changed.length === 0}
              onClick={() => run(() => fixCaptions({ reelId: reel.id, edits: changed }), draft.clear)}
            >
              Save fixes{changed.length ? ` (${changed.length})` : ""}
            </button>
            {changed.length > 0 && (
              <button className="text-sm text-zinc-500 underline" onClick={draft.clear}>
                Undo changes
              </button>
            )}
            <span className="text-xs text-zinc-500">
              Fixes are remembered for this footage, so other reels using it get them too. Clear a line to remove it.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

type MusicChoices = {
  tracks: { id: string; title: string; bpm: number | null; ready: boolean }[];
  projectTitle: string | null;
  projectBeatSync: boolean;
};

function MusicPanel({ reel, music, busy, run }: { reel: ReelView; music: MusicChoices; busy: boolean; run: Run }) {
  const own = reel.settings.music;
  const mode: "project" | "none" | "track" =
    own && "track_id" in own ? (own.track_id ? "track" : "none") : "project";
  const value = mode === "project" ? "" : mode === "none" ? "none" : (own?.track_id as string);
  const beatSync = own?.beat_sync ?? music.projectBeatSync;
  const hasMusic = mode === "track" || (mode === "project" && Boolean(music.projectTitle));
  const select = "rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-sm disabled:opacity-50";
  const used = reel.settings.music_used;

  const save = (v: string, sync: boolean | null) =>
    run(() =>
      saveReelMusic({
        reelId: reel.id,
        mode: v === "" ? "project" : v === "none" ? "none" : "track",
        trackId: v && v !== "none" ? v : null,
        beatSync: sync,
      })
    );

  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-2xl border border-zinc-200 bg-white px-5 py-4">
      <span className="text-base font-semibold">Music</span>
      <select className={select} disabled={busy} value={value} onChange={(e) => save(e.target.value, own?.beat_sync ?? null)}>
        <option value="">As the project ({music.projectTitle ?? "no music"})</option>
        <option value="none">No music</option>
        {music.tracks.map((t) => (
          <option key={t.id} value={t.id}>
            {t.title}
            {t.bpm ? ` · ${Math.round(Number(t.bpm))} BPM` : t.ready ? "" : " · still listening…"}
          </option>
        ))}
      </select>
      {hasMusic && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" disabled={busy} checked={beatSync} onChange={(e) => save(value, e.target.checked)} />
          Cut to the beat
        </label>
      )}
      {used && (
        <span className="text-xs text-zinc-500">
          Made with {used.title}
          {used.beat_sync ? ", cut to the beat" : ""}
        </span>
      )}
    </div>
  );
}

function BrandingPanel({
  reel,
  branding,
  busy,
  run,
}: {
  reel: ReelView;
  branding: BrandingChoice;
  busy: boolean;
  run: Run;
}) {
  const own = reel.settings.branding?.enabled;
  const value = own === undefined ? "" : own ? "on" : "off";
  const used = reel.settings.branding_used;
  const select = "rounded-lg border border-zinc-200 bg-white px-2 py-1.5 text-sm disabled:opacity-50";
  if (!branding.hasKit) {
    return (
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-2xl border border-zinc-200 bg-white px-5 py-4">
        <span className="text-base font-semibold">Branding</span>
        <span className="text-sm text-zinc-500">
          No brand kit for this client yet.{" "}
          <Link href={`/video/clients/${branding.clientId}`} className="font-medium text-zinc-900 underline">
            Set one up
          </Link>
        </span>
      </div>
    );
  }
  const usedParts = used
    ? [used.watermark ? "logo" : null, used.primary || used.accent ? "colours" : null, used.end_card ? "end card" : null]
        .filter(Boolean)
        .join(", ")
    : "";
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-2xl border border-zinc-200 bg-white px-5 py-4">
      <span className="text-base font-semibold">Branding</span>
      <select
        className={select}
        disabled={busy}
        value={value}
        onChange={(e) =>
          run(() =>
            saveReelBranding({ reelId: reel.id, enabled: e.target.value === "" ? null : e.target.value === "on" })
          )
        }
      >
        <option value="">As the project ({branding.projectEnabled ? "on" : "off"})</option>
        <option value="on">On</option>
        <option value="off">Off</option>
      </select>
      {reel.rendered_version != null && (
        <span className="text-xs text-zinc-500">
          {used ? `Made with ${usedParts || "the brand font"}` : "Made without branding"}
        </span>
      )}
      <Link href={`/video/clients/${branding.clientId}`} className="text-xs font-medium text-zinc-600 hover:text-zinc-900">
        Edit brand kit
      </Link>
    </div>
  );
}

function Progress({ label, pct }: { label: string; pct?: number }) {
  return (
    <div className="max-w-80 space-y-1">
      <div className="flex justify-between text-xs text-zinc-600">
        <span>{label}…</span>
        {pct ? <span>{pct}%</span> : null}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100">
        <div
          className={`h-full rounded-full bg-zinc-900 transition-all ${pct ? "" : "w-1/3 animate-pulse"}`}
          style={pct ? { width: `${Math.max(3, pct)}%` } : undefined}
        />
      </div>
    </div>
  );
}

// Keeps the first signed URL for a made version so auto-refresh doesn't
// restart playback.
function PlayerOnce({ src, poster, aspect, dim }: { src: string; poster: string | null; aspect: string; dim: boolean }) {
  const [stable] = useState({ src, poster });
  return (
    <video
      src={stable.src}
      poster={stable.poster ?? undefined}
      controls
      playsInline
      preload="metadata"
      className={`rounded-xl bg-black object-contain ${dim ? "opacity-60" : ""}`}
      style={phoneSize(aspect)}
    />
  );
}

// Every shot's own sound on or off in one click (each shot's Sound panel
// still sets its own). Locked shots are left as they are.
function ReelSoundBar({ reel, busy, run }: { reel: ReelView; busy: boolean; run: Run }) {
  const withSound = reel.shots.filter((s) => s.has_audio);
  if (withSound.length === 0) return null;
  const on = withSound.filter((s) => s.audio.keep !== false).length;
  const lockedOn = withSound.filter((s) => s.locked && s.audio.keep !== false).length;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl bg-zinc-50 px-4 py-3 text-base">
      <span className="text-zinc-700">
        {on === 0 ? "Every shot is muted" : on === withSound.length ? "Every shot keeps its own sound" : `${on} of ${withSound.length} shots keep their own sound`}
      </span>
      {on > lockedOn && (
        <button className={secondaryBtn} disabled={busy} onClick={() => run(() => setReelSound({ reelId: reel.id, keep: false }))}>
          Mute every shot
        </button>
      )}
      {on < withSound.length && (
        <button className="text-zinc-600 underline disabled:opacity-40" disabled={busy} onClick={() => run(() => setReelSound({ reelId: reel.id, keep: true }))}>
          Turn every shot&apos;s sound back on
        </button>
      )}
      {lockedOn > 0 && <span className="text-sm text-zinc-500">Locked shots aren&apos;t changed.</span>}
    </div>
  );
}
