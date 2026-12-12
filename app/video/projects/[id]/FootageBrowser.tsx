"use client";

import { useMemo, useState } from "react";
import { FIX_LABEL, FLAG_LABEL, formatDuration, type SegmentView } from "@/lib/video/types";
import TurnedVideo from "../../_components/TurnedVideo";
import { Chip, Pill } from "../../_components/ui";

// Relevance at or above this counts as "fits the brief" — same cut-off the
// worker uses for its stats (matcher.RELEVANT).
const RELEVANT = 0.5;
const PER_GROUP = 12;

type Tab = "fits" | "usable" | "excluded";

function fits(s: SegmentView) {
  return s.usable && !!s.match && !s.match.avoid_hit && s.match.relevance >= RELEVANT;
}
function excluded(s: SegmentView) {
  return !s.usable || !!s.match?.avoid_hit;
}

export default function FootageBrowser({
  segments,
  mustHaveText,
  categoryOrder,
  matched,
}: {
  segments: SegmentView[];
  mustHaveText: Record<string, string>;
  categoryOrder: string[];
  matched: boolean;
}) {
  const counts = useMemo(
    () => ({
      fits: segments.filter(fits).length,
      usable: segments.filter((s) => !excluded(s)).length,
      excluded: segments.filter(excluded).length,
    }),
    [segments]
  );
  const [tab, setTab] = useState<Tab>(matched && counts.fits > 0 ? "fits" : "usable");
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [preview, setPreview] = useState<SegmentView | null>(null);

  const groups = useMemo(() => {
    const pick = tab === "fits" ? fits : tab === "usable" ? (s: SegmentView) => !excluded(s) : excluded;
    const rows = segments.filter(pick);
    const by = new Map<string, SegmentView[]>();
    for (const s of rows) {
      const key =
        tab === "excluded"
          ? s.match?.avoid_hit
            ? "Matches something to avoid"
            : s.unusable_reason || "Not usable"
          : s.match?.category || "Not yet sorted";
      if (!by.has(key)) by.set(key, []);
      by.get(key)!.push(s);
    }
    const score = (s: SegmentView) => (s.match?.relevance ?? 0) * 2 + (s.score_interest ?? 0) + (s.score_technical ?? 0);
    for (const list of by.values()) list.sort((a, b) => score(b) - score(a));
    const order = (k: string) => {
      const i = categoryOrder.indexOf(k);
      return i === -1 ? 1000 : i;
    };
    return [...by.entries()].sort((a, b) => order(a[0]) - order(b[0]) || b[1].length - a[1].length);
  }, [segments, tab, categoryOrder]);

  if (segments.length === 0) return null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {matched && (
          <Chip active={tab === "fits"} onClick={() => setTab("fits")}>
            Fits the brief · {counts.fits}
          </Chip>
        )}
        <Chip active={tab === "usable"} onClick={() => setTab("usable")}>
          All usable · {counts.usable}
        </Chip>
        <Chip active={tab === "excluded"} onClick={() => setTab("excluded")}>
          Left out · {counts.excluded}
        </Chip>
      </div>

      {groups.length === 0 && (
        <p className="text-sm text-zinc-500">
          {tab === "fits" ? "Nothing in the footage clearly fits the brief yet." : "Nothing here."}
        </p>
      )}

      {groups.map(([name, list]) => {
        const shown = open[name] ? list : list.slice(0, PER_GROUP);
        return (
          <section key={name} className="space-y-2">
            <h3 className="text-sm font-semibold">
              {name} <span className="font-normal text-zinc-400">· {list.length}</span>
            </h3>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {shown.map((s) => (
                <SegmentCard key={s.id} s={s} mustHaveText={mustHaveText} onPlay={() => setPreview(s)} />
              ))}
            </div>
            {list.length > PER_GROUP && (
              <button
                className="text-xs font-medium text-zinc-600 underline"
                onClick={() => setOpen((o) => ({ ...o, [name]: !o[name] }))}
              >
                {open[name] ? "Show fewer" : `Show all ${list.length}`}
              </button>
            )}
          </section>
        );
      })}

      {preview?.preview_url && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setPreview(null)}
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
            {/* Media fragment: plays just this moment of the file. */}
            <TurnedVideo
              rotation={preview.rotation}
              key={preview.id}
              src={`${preview.preview_url}#t=${preview.start_s.toFixed(2)},${preview.end_s.toFixed(2)}`}
              controls
              autoPlay
              muted
              playsInline
              className="max-h-[80vh] w-full rounded-xl bg-black"
            />
            <div className="mt-2 flex items-center justify-between gap-4 text-sm text-white">
              <span className="truncate">
                {preview.filename} · {formatDuration(preview.start_s)}–{formatDuration(preview.end_s)}
              </span>
              <button className="underline" onClick={() => setPreview(null)}>
                Close
              </button>
            </div>
            {preview.match?.rationale && <p className="mt-1 text-sm text-zinc-300">{preview.match.rationale}</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function SegmentCard({
  s,
  mustHaveText,
  onPlay,
}: {
  s: SegmentView;
  mustHaveText: Record<string, string>;
  onPlay: () => void;
}) {
  const fit = s.match && s.usable && !s.match.avoid_hit ? Math.round(s.match.relevance * 100) : null;
  const problems = s.flags.filter((f) => f !== "smooth_movement");
  return (
    <div className="group overflow-hidden rounded-xl border border-zinc-200 bg-white">
      <button
        type="button"
        className="relative block aspect-video w-full bg-zinc-100"
        onClick={onPlay}
        disabled={!s.preview_url}
        aria-label="Play this moment"
      >
        {s.thumbnail_url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={s.thumbnail_url} alt="" loading="lazy" className="h-full w-full object-cover" />
        ) : (
          <span className="absolute inset-0 flex items-center justify-center text-xs text-zinc-400">No preview</span>
        )}
        <span className="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-white">
          {(s.end_s - s.start_s).toFixed(1)}s
        </span>
        {s.preview_url && (
          <span className="absolute inset-0 flex items-center justify-center bg-black/0 text-2xl text-white opacity-0 transition group-hover:bg-black/30 group-hover:opacity-100">
            ▶
          </span>
        )}
      </button>
      <div className="space-y-1.5 p-3">
        <p className="line-clamp-3 text-sm text-zinc-800">
          {s.description || (s.usable ? "Not described yet" : s.unusable_reason || "Not usable")}
        </p>
        <div className="truncate text-[11px] text-zinc-400" title={s.filename}>
          {s.filename} · {formatDuration(s.start_s)}–{formatDuration(s.end_s)}
        </div>
        <div className="flex flex-wrap gap-1">
          {fit != null && <Pill tone={fit >= RELEVANT * 100 ? "green" : "grey"}>Brief fit {fit}%</Pill>}
          {s.match?.avoid_hit && <Pill tone="red">Avoid</Pill>}
          {(s.match?.must_have ?? []).map((id) =>
            mustHaveText[id] ? (
              <Pill key={id} tone="blue">
                ✓ {mustHaveText[id]}
              </Pill>
            ) : null
          )}
          {s.shot_type && <Pill>{s.shot_type}</Pill>}
          {problems.map((f) => (
            <Pill key={f} tone="amber">
              {FLAG_LABEL[f] ?? f}
            </Pill>
          ))}
          {s.fixable.map((f) => (
            <Pill key={f}>{FIX_LABEL[f] ?? f}</Pill>
          ))}
        </div>
      </div>
    </div>
  );
}
