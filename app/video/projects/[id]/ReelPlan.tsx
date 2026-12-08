"use client";

import { useEffect, useState, useTransition } from "react";
import { clearDraft, readDraft, writeDraft } from "@/lib/draft-storage";
import { FIX_LABEL, ROLE_LABEL, formatDuration, type PlanSummary, type ReelView, type ShotView } from "@/lib/video/types";
import { approvePlan, planReels, removeReel, removeShot } from "../../actions";
import { Pill, inputCls, primaryBtn, secondaryBtn } from "../../_components/ui";

type Props = {
  projectId: string;
  reels: ReelView[];
  plan: PlanSummary | null;
  approved: boolean;
  approvePlanFirst: boolean;
  canPlan: boolean;        // brief check done and current
  planning: boolean;       // a plan job is queued/running
  blockedReason: string | null;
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
            {pending ? "Starting…" : "Make my reels"}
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
            <button className={secondaryBtn} disabled={pending || planning} onClick={() => replan(true)}>
              Make {plan.requested} anyway
            </button>
          </div>
        </div>
      )}

      {reels.map((r, i) => (
        <ReelCard
          key={r.id}
          reel={r}
          index={i}
          busy={pending || planning}
          onPlay={setPreview}
          onRemoveShot={(id) => run(() => removeShot(id))}
          onRemoveReel={() => {
            if (confirm(`Remove "${r.title}" from the plan?`)) run(() => removeReel(r.id));
          }}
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
            Want something different?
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
              disabled={pending || planning || !canPlan}
              onClick={() => {
                if (confirm("Re-plan? This replaces the current plan, including any shots you removed.")) replan();
              }}
            >
              Re-plan
            </button>
            {approvePlanFirst && !approved && (
              <button className={primaryBtn} disabled={pending || planning} onClick={() => run(() => approvePlan(projectId))}>
                Approve plan
              </button>
            )}
            {approved && <Pill tone="green">Plan approved</Pill>}
          </div>
          {!canPlan && blockedReason && <p className="text-xs text-zinc-500">{blockedReason}</p>}
          <p className="text-xs text-zinc-500">Rendering the finished reels arrives in the next update.</p>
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

function ReelCard({
  reel,
  index,
  busy,
  onPlay,
  onRemoveShot,
  onRemoveReel,
}: {
  reel: ReelView;
  index: number;
  busy: boolean;
  onPlay: (s: ShotView) => void;
  onRemoveShot: (id: string) => void;
  onRemoveReel: () => void;
}) {
  const dur = Math.round(reel.duration_s ?? 0);
  const hook = reel.settings.hook_text?.trim();
  const cta = reel.settings.cta_text?.trim();
  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium uppercase tracking-wide text-zinc-400">
            Reel {index + 1}
            {reel.theme ? ` · ${reel.theme}` : ""}
          </div>
          <h3 className="text-base font-semibold">{reel.title}</h3>
          {reel.purpose && <p className="text-sm text-zinc-600">{reel.purpose}</p>}
        </div>
        <div className="flex items-center gap-2 text-sm text-zinc-500">
          <span>
            {dur}s{reel.target_duration_s ? ` of ${reel.target_duration_s}s` : ""} · {reel.shots.length} shots ·{" "}
            {reel.aspect_ratio}
          </span>
          <button className="text-xs text-zinc-400 hover:text-rose-600 disabled:opacity-40" disabled={busy} onClick={onRemoveReel}>
            Remove
          </button>
        </div>
      </div>

      {(hook || cta) && (
        <div className="flex flex-wrap gap-2 text-xs text-zinc-600">
          {hook && <span className="rounded-lg bg-zinc-50 px-2 py-1">Suggested opening text: “{hook}”</span>}
          {cta && <span className="rounded-lg bg-zinc-50 px-2 py-1">Closing: “{cta}”</span>}
        </div>
      )}
      {(reel.settings.notes ?? []).map((n) => (
        <p key={n} className="text-xs text-amber-800">
          {n}
        </p>
      ))}

      <div className="flex gap-2 overflow-x-auto pb-1">
        {reel.shots.map((s) => (
          <div key={s.id} className="group relative w-32 shrink-0">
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
              disabled={busy}
              onClick={() => onRemoveShot(s.id)}
            >
              ×
            </button>
            <div className="mt-1 truncate text-[11px] text-zinc-500" title={`${s.filename} ${formatDuration(s.src_start_s)}`}>
              {s.role && ROLE_LABEL[s.role] ? `${ROLE_LABEL[s.role]} · ` : ""}
              {s.filename} {formatDuration(s.src_start_s)}
            </div>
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
    </div>
  );
}
