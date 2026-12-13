"use client";

import Link from "next/link";
import { useEffect, useState, useTransition } from "react";
import { clearDraft, readDraft, writeDraft } from "@/lib/draft-storage";
import {
  FIX_LABEL,
  ROLE_LABEL,
  formatDuration,
  type PlanSummary,
  type ReelView,
  type ShotView,
} from "@/lib/video/types";
import { makeReels, planReels, remakeReel, removeReel, removeShot, saveReelText } from "../../actions";
import PostCaption from "../../_components/PostCaption";
import { Pill, inputCls, primaryBtn, secondaryBtn } from "../../_components/ui";

type ReelJob = { status: string; progress: number; message: string | null };

type Props = {
  projectId: string;
  reels: ReelView[];
  plan: PlanSummary | null;
  approved: boolean;
  approvePlanFirst: boolean;
  canPlan: boolean;        // brief check done and current
  planning: boolean;       // a plan job is queued/running
  blockedReason: string | null;
  reelJobs: Record<string, ReelJob>;
  exportUrl: string | null;
  exporting: boolean;
};

export default function ReelPlan(props: Props) {
  const { projectId, reels, plan, approved, approvePlanFirst, canPlan, planning, blockedReason } = props;
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ShotView | null>(null);
  const [dismissedRec, setDismissedRec] = useState(false);

  // Re-plan direction: a typed-but-unsent instruction survives a refresh.
  const draftKey = `video-replan:${projectId}`;
  const [instruction, setInstruction] = useState("");
  useEffect(() => {
    const d = readDraft<string>(draftKey);
    if (d) setInstruction(d);
  }, [draftKey]);
  useEffect(() => {
    if (instruction.trim()) writeDraft(draftKey, instruction);
    else clearDraft(draftKey);
  }, [draftKey, instruction]);

  function run(fn: () => Promise<{ ok: boolean; error?: string }>, after?: () => void) {
    start(async () => {
      setError(null);
      const r = await fn();
      if (!r.ok) setError(r.error ?? "Something went wrong");
      else after?.();
    });
  }

  const replan = (forceCount = false) =>
    run(
      () => planReels({ projectId, instruction, forceCount }),
      () => {
        setInstruction("");
        clearDraft(draftKey);
      }
    );

  const showRec = plan && plan.requested && plan.planned < plan.requested && !plan.force_count && !dismissedRec;
  const unmade = reels.filter((r) => r.status === "planned" || r.status === "failed");
  const making = reels.some((r) => r.status === "queued" || r.status === "rendering");
  const madeCount = reels.filter((r) => r.status === "ready").length;
  const neverMade = reels.every((r) => !r.play_url);
  const busy = pending || planning;

  return (
    <div className="space-y-4">
      {error && <p className="rounded-xl bg-rose-50 px-4 py-2 text-sm text-rose-700">{error}</p>}

      {reels.length === 0 && !planning && (
        <div className="space-y-2">
          <p className="text-sm text-zinc-600">
            {plan?.reason && plan.planned === 0
              ? plan.reason
              : "We'll group the best moments into distinct reels, each with its own story. You can review the plan before anything is made."}
          </p>
          <button className={primaryBtn} disabled={!canPlan || pending} onClick={() => replan()}>
            {pending ? "Starting…" : "Plan my reels"}
          </button>
          {!canPlan && blockedReason && <p className="text-xs text-zinc-500">{blockedReason}</p>}
        </div>
      )}

      {planning && (
        <div className="space-y-1">
          <div className="text-xs text-zinc-600">Planning your reels…</div>
          <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100">
            <div className="h-full w-1/3 animate-pulse rounded-full bg-zinc-900" />
          </div>
        </div>
      )}

      {showRec && plan && (
        <div className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900">
          <div className="font-semibold">
            We recommend {plan.planned} reel{plan.planned === 1 ? "" : "s"}, not {plan.requested}
          </div>
          {plan.reason && <p className="mt-1">{plan.reason}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <button className={secondaryBtn} onClick={() => setDismissedRec(true)}>
              Keep {plan.planned}
            </button>
            <button className={secondaryBtn} disabled={busy || making} onClick={() => replan(true)}>
              Make {plan.requested} anyway
            </button>
          </div>
        </div>
      )}

      {/* The one main action: make what isn't made yet. */}
      {reels.length > 0 && !planning && unmade.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl bg-zinc-50 p-4">
          <button className={primaryBtn} disabled={busy || making} onClick={() => run(() => makeReels(projectId))}>
            {neverMade
              ? approvePlanFirst && !approved
                ? `Approve plan & make ${reels.length === 1 ? "the reel" : `all ${reels.length} reels`}`
                : `Make ${reels.length === 1 ? "the reel" : `all ${reels.length} reels`}`
              : `Make ${unmade.length} changed reel${unmade.length === 1 ? "" : "s"}`}
          </button>
          <span className="text-xs text-zinc-500">
            Usually a minute or two per reel. You can leave this page; it keeps going.
          </span>
        </div>
      )}

      {madeCount > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          {props.exportUrl ? (
            <a href={props.exportUrl} className={secondaryBtn}>
              Download all ({madeCount}) as ZIP
            </a>
          ) : props.exporting || making ? (
            <span className="text-sm text-zinc-500">Preparing the ZIP of all reels…</span>
          ) : null}
        </div>
      )}

      {reels.map((r, i) => (
        <ReelCard
          editHref={`/video/projects/${projectId}/reels/${r.id}`}
          key={r.id}
          reel={r}
          index={i}
          job={props.reelJobs[r.id]}
          busy={busy}
          onPlay={setPreview}
          onRemoveShot={(id) => run(() => removeShot(id))}
          onRemake={() => run(() => remakeReel(r.id))}
          onRemoveReel={() => {
            if (confirm(`Remove "${r.title}"? Its made video is deleted too.`)) run(() => removeReel(r.id));
          }}
          onError={setError}
        />
      ))}

      {plan && plan.dropped.length > 0 && reels.length > 0 && (
        <details className="text-sm text-zinc-600">
          <summary className="cursor-pointer">Ideas we left out ({plan.dropped.length})</summary>
          <ul className="mt-2 space-y-1">
            {plan.dropped.map((d) => (
              <li key={d.title}>
                · <span className="font-medium">{d.title}</span>: {d.reason}
              </li>
            ))}
          </ul>
        </details>
      )}

      {reels.length > 0 && (
        <div className="space-y-3 border-t border-zinc-100 pt-4">
          <label className="block text-sm font-medium" htmlFor="replan">
            Want a different plan?
          </label>
          <textarea
            id="replan"
            className={inputCls}
            rows={2}
            maxLength={1000}
            placeholder="e.g. More close-ups, keep them under 20 seconds, open on the cocktails"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              className={secondaryBtn}
              disabled={busy || making || !canPlan}
              onClick={() => {
                if (confirm("Re-plan? This replaces every reel, including made videos and your edits.")) replan();
              }}
            >
              Re-plan
            </button>
            {approved && <Pill tone="green">Plan approved</Pill>}
          </div>
          {!canPlan && blockedReason && <p className="text-xs text-zinc-500">{blockedReason}</p>}
        </div>
      )}

      {preview?.preview_url && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setPreview(null)}
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
            <video
              key={preview.id}
              src={`${preview.preview_url}#t=${preview.src_start_s.toFixed(2)},${preview.src_end_s.toFixed(2)}`}
              controls
              autoPlay
              muted
              playsInline
              className="max-h-[80vh] w-full rounded-xl bg-black"
            />
            <div className="mt-2 flex items-center justify-between gap-4 text-sm text-white">
              <span className="truncate">
                {preview.filename} · {formatDuration(preview.src_start_s)}–{formatDuration(preview.src_end_s)}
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

const ASPECT_CLASS: Record<string, string> = {
  "9:16": "aspect-[9/16] w-48",
  "1:1": "aspect-square w-60",
  "16:9": "aspect-video w-80",
};

function ReelCard({
  reel,
  index,
  job,
  busy,
  onPlay,
  onRemoveShot,
  onRemake,
  onRemoveReel,
  onError,
  editHref,
}: {
  editHref: string;
  reel: ReelView;
  index: number;
  job?: ReelJob;
  busy: boolean;
  onPlay: (s: ShotView) => void;
  onRemoveShot: (id: string) => void;
  onRemake: () => void;
  onRemoveReel: () => void;
  onError: (e: string) => void;
}) {
  const dur = Math.round(reel.duration_s ?? 0);
  const working = reel.status === "queued" || reel.status === "rendering";
  const outdated = Boolean(reel.play_url) && reel.status === "planned";
  const [editingText, setEditingText] = useState(false);

  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium uppercase tracking-wide text-zinc-400">
            Reel {index + 1}
            {reel.theme ? ` · ${reel.theme}` : ""}
          </div>
          <h3 className="text-base font-semibold">
            <Link href={editHref} className="hover:underline">
              {reel.title}
            </Link>
          </h3>
          {reel.purpose && <p className="text-sm text-zinc-600">{reel.purpose}</p>}
        </div>
        <div className="flex items-center gap-2 text-sm text-zinc-500">
          <ReelStatusPill reel={reel} job={job} outdated={outdated} />
          <Link href={editHref} className="rounded-lg bg-zinc-100 px-2 py-1 text-xs font-medium text-zinc-800 hover:bg-zinc-200">
            Open editor
          </Link>
          <span>
            {dur}s{reel.target_duration_s ? ` of ${reel.target_duration_s}s` : ""} · {reel.shots.length} shots ·{" "}
            {reel.aspect_ratio}
          </span>
        </div>
      </div>

      {working && (
        <div className="space-y-1">
          <div className="flex justify-between text-xs text-zinc-600">
            <span>{job?.message ?? (reel.status === "queued" ? "Waiting to start" : "Making")}…</span>
            {job?.progress ? <span>{job.progress}%</span> : null}
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100">
            <div
              className={`h-full rounded-full bg-zinc-900 transition-all ${job?.progress ? "" : "w-1/4 animate-pulse"}`}
              style={job?.progress ? { width: `${Math.max(3, job.progress)}%` } : undefined}
            />
          </div>
        </div>
      )}
      {reel.status === "failed" && reel.error && (
        <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">Couldn&apos;t make this reel: {reel.error}</p>
      )}

      <div className="flex flex-wrap gap-4">
        {reel.play_url && (
          <div className="space-y-2">
            <StableVideo
              key={`${reel.id}:${reel.rendered_version}`}
              src={reel.play_url}
              poster={reel.poster_url}
              className={`${ASPECT_CLASS[reel.aspect_ratio] ?? ASPECT_CLASS["9:16"]} rounded-xl bg-black object-contain ${outdated ? "opacity-60" : ""}`}
            />
            <div className="flex flex-wrap gap-2">
              {reel.download_url && (
                <a href={reel.download_url} className={secondaryBtn}>
                  Download
                </a>
              )}
            </div>
            {outdated && <p className="text-xs text-amber-800">Changed since this was made.</p>}
            {(reel.settings.made_from_preview ?? []).length > 0 && (
              <p className="max-w-48 text-xs text-zinc-500">
                Made from the preview copy: the original of {reel.settings.made_from_preview!.join(", ")} was deleted
                after 90 days.
              </p>
            )}
          </div>
        )}

        <div className="min-w-0 flex-1 space-y-3">
          <TextSettings reel={reel} editing={editingText} setEditing={setEditingText} busy={busy || working} onError={onError} />
          <PostCaption caption={reel.settings.post_caption} hashtags={reel.settings.hashtags} compact />

          {(reel.settings.notes ?? []).map((n) => (
            <p key={n} className="text-xs text-amber-800">
              {n}
            </p>
          ))}

          <div className="flex gap-2 overflow-x-auto pb-1">
            {reel.shots.map((s) => (
              <div key={s.id} className="group relative w-28 shrink-0">
                <button
                  type="button"
                  className="relative block aspect-video w-full overflow-hidden rounded-lg bg-zinc-100"
                  onClick={() => onPlay(s)}
                  disabled={!s.preview_url}
                  title={s.description ?? undefined}
                >
                  {s.thumbnail_url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={s.thumbnail_url} alt="" loading="lazy" className="h-full w-full object-cover" />
                  )}
                  <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 text-[10px] font-medium text-white">
                    {(s.src_end_s - s.src_start_s).toFixed(1)}s
                  </span>
                </button>
                <button
                  type="button"
                  aria-label="Remove this shot"
                  className="absolute right-1 top-1 hidden h-5 w-5 items-center justify-center rounded-full bg-black/70 text-xs text-white group-hover:flex disabled:opacity-40"
                  disabled={busy || reel.shots.length <= 1}
                  onClick={() => onRemoveShot(s.id)}
                >
                  ×
                </button>
                <div className="mt-1 truncate text-[11px] text-zinc-500" title={`${s.filename} ${formatDuration(s.src_start_s)}`}>
                  {s.role && ROLE_LABEL[s.role] ? `${ROLE_LABEL[s.role]} · ` : ""}
                  {s.filename} {formatDuration(s.src_start_s)}
                </div>
                {s.text && (
                  <div className="truncate text-[11px] italic text-zinc-700" title={s.text}>
                    “{s.text}”
                  </div>
                )}
                {Object.keys(s.enhance).length > 0 && (
                  <div className="truncate text-[10px] text-zinc-400">
                    {Object.keys(s.enhance)
                      .map((k) => FIX_LABEL[k]?.replace("can ", "") ?? k)
                      .join(", ")}
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-3 text-xs">
            {(reel.status === "ready" || reel.status === "failed" || outdated) && (
              <button className="font-medium text-zinc-900 underline disabled:opacity-40" disabled={busy} onClick={onRemake}>
                {reel.status === "failed" ? "Try again" : outdated ? "Make again with changes" : "Make again"}
              </button>
            )}
            <button className="text-zinc-400 hover:text-rose-600 disabled:opacity-40" disabled={busy} onClick={onRemoveReel}>
              Remove reel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// The page refreshes while work is running, and every refresh signs fresh
// URLs. Keep the first URL for a given made version so playback isn't reset.
function StableVideo({ src, poster, className }: { src: string; poster: string | null; className: string }) {
  const [stable] = useState({ src, poster });
  return (
    <video
      src={stable.src}
      poster={stable.poster ?? undefined}
      controls
      playsInline
      preload="none"
      className={className}
    />
  );
}

function ReelStatusPill({ reel, job, outdated }: { reel: ReelView; job?: ReelJob; outdated: boolean }) {
  if (reel.status === "ready") return <Pill tone="green">Ready</Pill>;
  if (reel.status === "failed") return <Pill tone="red">Couldn&apos;t make</Pill>;
  if (reel.status === "rendering" || job?.status === "running") return <Pill tone="blue">Making</Pill>;
  if (reel.status === "queued") return <Pill tone="grey">Queued</Pill>;
  if (outdated) return <Pill tone="amber">Changed</Pill>;
  return <Pill>Planned</Pill>;
}

// Review/edit the suggested opening line and CTA; off by default (captions
// are optional in v1). Typed-but-unsaved text survives a refresh.
function TextSettings({
  reel,
  editing,
  setEditing,
  busy,
  onError,
}: {
  reel: ReelView;
  editing: boolean;
  setEditing: (v: boolean) => void;
  busy: boolean;
  onError: (e: string) => void;
}) {
  const saved = {
    hook: reel.settings.hook_text ?? "",
    cta: reel.settings.cta_text ?? "",
    show: Boolean(reel.settings.show_text),
  };
  const key = `video-reel-text:${reel.id}`;
  const [form, setForm] = useState(saved);
  const [pending, start] = useTransition();

  useEffect(() => {
    const d = readDraft<typeof saved>(key);
    if (d) {
      setForm(d);
      setEditing(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    if (!editing) return;
    if (form.hook === saved.hook && form.cta === saved.cta && form.show === saved.show) clearDraft(key);
    else writeDraft(key, form);
  }, [editing, form, key, saved.hook, saved.cta, saved.show]);

  if (!editing) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-600">
        {saved.show && (saved.hook || saved.cta) ? (
          <>
            {saved.hook && <span className="rounded-lg bg-zinc-50 px-2 py-1">Opening text: “{saved.hook}”</span>}
            {saved.cta && <span className="rounded-lg bg-zinc-50 px-2 py-1">Closing text: “{saved.cta}”</span>}
          </>
        ) : (
          <span className="text-zinc-400">
            No on-screen text{saved.hook ? ` (suggested: “${saved.hook}”)` : ""}
          </span>
        )}
        <button className="font-medium text-zinc-900 underline disabled:opacity-40" disabled={busy} onClick={() => setEditing(true)}>
          Edit text
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-lg border border-zinc-200 p-3">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.show} onChange={(e) => setForm({ ...form, show: e.target.checked })} />
        Show text on the video
      </label>
      <input
        className={inputCls}
        maxLength={80}
        placeholder="Opening line (shown over the first shot)"
        value={form.hook}
        onChange={(e) => setForm({ ...form, hook: e.target.value })}
      />
      <input
        className={inputCls}
        maxLength={80}
        placeholder="Closing call to action (over the last shot)"
        value={form.cta}
        onChange={(e) => setForm({ ...form, cta: e.target.value })}
      />
      <div className="flex gap-2">
        <button
          className={secondaryBtn}
          disabled={pending}
          onClick={() =>
            start(async () => {
              const r = await saveReelText({ reelId: reel.id, hookText: form.hook, ctaText: form.cta, showText: form.show });
              if (!r.ok) onError(r.error);
              else {
                clearDraft(key);
                setEditing(false);
              }
            })
          }
        >
          {pending ? "Saving…" : "Save text"}
        </button>
        <button
          className="text-sm text-zinc-500 underline"
          onClick={() => {
            clearDraft(key);
            setForm(saved);
            setEditing(false);
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
