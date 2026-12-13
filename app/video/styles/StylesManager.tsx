"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { clearDraft, readDraft, writeDraft } from "@/lib/draft-storage";
import {
  BRAND_FONT_LABEL,
  CAPTION_STYLE_LABEL,
  GRADES,
  GRADE_LABEL,
  TEXT_STYLES,
  TEXT_STYLE_LABEL,
  TRANSITIONS,
  TRANSITION_LABEL,
  type Grade,
  type StylePreset,
  type TextStyle,
  type Transition,
  hasRecipe,
} from "@/lib/video/types";
import { researchTrendsNow, reviewStylePreset, saveStylePreset, setStylePresetActive } from "../actions";
import { Toggle } from "../_components/ProjectForm";
import { Card, Chip, Pill, inputCls, primaryBtn, secondaryBtn } from "../_components/ui";

type Draft = {
  id: string | null;
  name: string;
  description: string;
  pace: "slow" | "medium" | "fast";
  avgShotS: number;
  exampleUrl: string;
  isTrend: boolean;
  grade: Grade;
  transition: Transition;
  transitionS: number;
  textStyle: TextStyle;
  matchShots: boolean;
};

const EMPTY: Draft = {
  id: null,
  name: "",
  description: "",
  pace: "medium",
  avgShotS: 2.5,
  exampleUrl: "",
  isTrend: true,
  grade: "natural",
  transition: "cut",
  transitionS: 0.3,
  textStyle: "bold_box",
  matchShots: true,
};
const KEY = "video:style-preset";

export default function StylesManager({ presets }: { presets: StylePreset[] }) {
  const [editing, setEditing] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showRejected, setShowRejected] = useState(false);
  const [pending, start] = useTransition();
  const drafts = presets.filter((p) => p.status === "draft");
  const library = presets.filter((p) => p.status === "approved");
  const rejected = presets.filter((p) => p.status === "rejected");
  const review = (id: string, verdict: "approve" | "reject") =>
    start(async () => {
      const r = await reviewStylePreset(id, verdict);
      setError(r.ok ? null : r.error);
    });
  const hydrated = useRef(false);

  useEffect(() => {
    const d = readDraft<Draft>(KEY);
    if (d) setEditing({ ...EMPTY, ...d }); // older drafts lack the look fields
    hydrated.current = true;
  }, []);

  useEffect(() => {
    if (!hydrated.current) return;
    if (editing) writeDraft(KEY, editing);
    else clearDraft(KEY);
  }, [editing]);

  const edit = (p: StylePreset) =>
    setEditing({
      id: p.id,
      name: p.name,
      description: p.description,
      pace: p.pace,
      avgShotS: Number(p.avg_shot_s),
      exampleUrl: p.example_url ?? "",
      isTrend: p.is_trend,
      grade: p.grade ?? "natural",
      transition: p.transition ?? "cut",
      transitionS: Number(p.transition_s ?? 0.3),
      textStyle: p.text_style ?? "bold_box",
      matchShots: p.match_shots ?? true,
    });

  return (
    <div className="space-y-4">
      <Card className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="font-medium">Trend research</div>
          <p className="text-sm text-zinc-500">
            Every Monday the AI searches the web for short-form formats that are working now and adds them below to
            review. Approved styles write the hook, the on-screen story and the post caption.
          </p>
          {notice && <p className="mt-1 text-sm text-emerald-700">{notice}</p>}
          {error && !editing && <p className="mt-1 text-sm text-rose-700">{error}</p>}
        </div>
        <button
          className={secondaryBtn}
          disabled={pending}
          onClick={() =>
            start(async () => {
              const r = await researchTrendsNow();
              if (r.ok) {
                setNotice("Researching now. New trends appear here to review in a few minutes; refresh to see them.");
                setError(null);
              } else setError(r.error);
            })
          }
        >
          Find new trends now
        </button>
      </Card>

      {drafts.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-sm font-semibold">New trends to review ({drafts.length})</h2>
          <Card className="divide-y divide-zinc-100 p-0">
            {drafts.map((p) => (
              <div key={p.id} className="space-y-2 px-5 py-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 font-medium">
                      {p.name}
                      <Pill tone="amber">New trend</Pill>
                    </div>
                    <div className="mt-0.5 text-sm text-zinc-500">{p.description}</div>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <button className={primaryBtn} disabled={pending} onClick={() => review(p.id, "approve")}>
                      Approve
                    </button>
                    <button className={secondaryBtn} disabled={pending} onClick={() => review(p.id, "reject")}>
                      Not for us
                    </button>
                  </div>
                </div>
                <RecipeSummary preset={p} />
              </div>
            ))}
          </Card>
        </div>
      )}

      {!editing && (
        <button className={primaryBtn} onClick={() => setEditing({ ...EMPTY })}>
          + Add a style or trend
        </button>
      )}

      {editing && (
        <Card className="space-y-4">
          <h2 className="text-base font-semibold">{editing.id ? "Edit style" : "New style"}</h2>
          <input
            className={inputCls}
            placeholder="Name, e.g. 'Day in the life' or 'POV walk-in'"
            value={editing.name}
            maxLength={80}
            onChange={(e) => setEditing({ ...editing, name: e.target.value })}
          />
          <textarea
            className={`${inputCls} min-h-20`}
            placeholder="Describe how it's edited — pacing, shot order, hook, text, sound."
            value={editing.description}
            maxLength={500}
            onChange={(e) => setEditing({ ...editing, description: e.target.value })}
          />
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">Pace</span>
            {(["slow", "medium", "fast"] as const).map((p) => (
              <Chip
                key={p}
                active={editing.pace === p}
                onClick={() => setEditing({ ...editing, pace: p, avgShotS: p === "fast" ? 1.2 : p === "slow" ? 3.5 : 2.5 })}
              >
                {p[0].toUpperCase() + p.slice(1)}
              </Chip>
            ))}
          </div>
          <div className="space-y-3 rounded-xl bg-zinc-50 p-4">
            <div className="text-sm font-medium">Look</div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-20 text-sm text-zinc-500">Colour</span>
              {GRADES.map((g) => (
                <Chip key={g} active={editing.grade === g} onClick={() => setEditing({ ...editing, grade: g })}>
                  {GRADE_LABEL[g]}
                </Chip>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-20 text-sm text-zinc-500">Between shots</span>
              {TRANSITIONS.map((t) => (
                <Chip key={t} active={editing.transition === t} onClick={() => setEditing({ ...editing, transition: t })}>
                  {TRANSITION_LABEL[t]}
                </Chip>
              ))}
              {editing.transition !== "cut" && (
                <label className="flex items-center gap-2 text-sm text-zinc-600">
                  <input
                    type="range"
                    min={0.1}
                    max={1}
                    step={0.05}
                    value={editing.transitionS}
                    onChange={(e) => setEditing({ ...editing, transitionS: Number(e.target.value) })}
                  />
                  {editing.transitionS.toFixed(2)}s
                </label>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="w-20 text-sm text-zinc-500">Text</span>
              {TEXT_STYLES.map((t) => (
                <Chip key={t} active={editing.textStyle === t} onClick={() => setEditing({ ...editing, textStyle: t })}>
                  {TEXT_STYLE_LABEL[t]}
                </Chip>
              ))}
            </div>
            <Toggle
              checked={editing.matchShots}
              onChange={(v) => setEditing({ ...editing, matchShots: v })}
              label="Even out colour and brightness between shots"
            />
          </div>
          <input
            className={inputCls}
            placeholder="Example link (optional) — https://…"
            value={editing.exampleUrl}
            maxLength={500}
            onChange={(e) => setEditing({ ...editing, exampleUrl: e.target.value })}
          />
          <Toggle checked={editing.isTrend} onChange={(v) => setEditing({ ...editing, isTrend: v })} label="Mark as a current trend" />
          {error && <p className="text-sm text-rose-700">{error}</p>}
          <div className="flex gap-2">
            <button
              className={primaryBtn}
              disabled={pending || !editing.name.trim()}
              onClick={() =>
                start(async () => {
                  const r = await saveStylePreset(editing);
                  if (r.ok) {
                    setEditing(null);
                    setError(null);
                  } else setError(r.error);
                })
              }
            >
              Save
            </button>
            <button className={secondaryBtn} onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </Card>
      )}

      <Card className="divide-y divide-zinc-100 p-0">
        {library.map((p) => (
          <div key={p.id} className={`flex items-start justify-between gap-4 px-5 py-4 ${p.active ? "" : "opacity-50"}`}>
            <div className="min-w-0">
              <div className="flex items-center gap-2 font-medium">
                {p.name}
                {p.is_trend && <Pill tone="amber">Trend</Pill>}
                {!p.active && <Pill>Hidden</Pill>}
              </div>
              <div className="mt-0.5 text-sm text-zinc-500">{p.description}</div>
              {hasRecipe(p) && <RecipeSummary preset={p} compact />}
              <div className="mt-1 text-xs text-zinc-400">
                {p.pace} pace · ~{Number(p.avg_shot_s)}s shots · {GRADE_LABEL[p.grade] ?? p.grade} ·{" "}
                {TRANSITION_LABEL[p.transition] ?? p.transition}
                {p.example_url && (
                  <>
                    {" · "}
                    <a href={p.example_url} target="_blank" rel="noreferrer" className="underline">example</a>
                  </>
                )}
              </div>
            </div>
            <div className="flex shrink-0 gap-3 text-sm">
              <button className="text-zinc-600 hover:text-zinc-900" onClick={() => edit(p)}>
                Edit
              </button>
              <button
                className="text-zinc-600 hover:text-zinc-900"
                disabled={pending}
                onClick={() => start(async () => void (await setStylePresetActive(p.id, !p.active)))}
              >
                {p.active ? "Hide" : "Show"}
              </button>
            </div>
          </div>
        ))}
      </Card>

      {rejected.length > 0 && (
        <div className="text-sm">
          <button className="text-zinc-500 underline" onClick={() => setShowRejected((v) => !v)}>
            {showRejected ? "Hide" : "Show"} trends set aside ({rejected.length})
          </button>
          {showRejected && (
            <Card className="mt-2 divide-y divide-zinc-100 p-0">
              {rejected.map((p) => (
                <div key={p.id} className="flex items-start justify-between gap-4 px-5 py-3 opacity-70">
                  <div className="min-w-0">
                    <div className="font-medium">{p.name}</div>
                    <div className="text-xs text-zinc-500">{p.description}</div>
                  </div>
                  <button
                    className="shrink-0 text-zinc-600 hover:text-zinc-900"
                    disabled={pending}
                    onClick={() => review(p.id, "approve")}
                  >
                    Approve after all
                  </button>
                </div>
              ))}
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

// What a style's recipe makes: the story beats, the hook, text, captions, font.
function RecipeSummary({ preset: p, compact = false }: { preset: StylePreset; compact?: boolean }) {
  const r = p.recipe ?? {};
  const beats = r.beats ?? [];
  const text =
    r.text_mode === "story" ? "Story text on each beat" : r.text_mode === "none" ? "No on-screen text" : "Hook + call to action";
  return (
    <div className={`space-y-1.5 ${compact ? "mt-1.5" : ""}`}>
      {beats.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-xs">
          {beats.map((b, i) => (
            <span key={i} title={b.goal} className="rounded-full bg-zinc-100 px-2 py-0.5 text-zinc-700">
              {i + 1}. {b.name}
            </span>
          ))}
        </div>
      )}
      {!compact && r.hook_formula && (
        <p className="text-xs text-zinc-600">
          <span className="font-medium">Hook:</span> {r.hook_formula}
        </p>
      )}
      {!compact && r.why_trending && (
        <p className="text-xs text-zinc-600">
          <span className="font-medium">Why now:</span> {r.why_trending}
        </p>
      )}
      <p className="text-xs text-zinc-400">
        {text}
        {r.caption_style ? ` · ${CAPTION_STYLE_LABEL[r.caption_style] ?? r.caption_style} captions` : ""}
        {r.font ? ` · ${BRAND_FONT_LABEL[r.font] ?? r.font} font` : ""}
        {r.music_mood ? ` · music: ${r.music_mood}` : ""}
        {p.researched_at ? ` · researched ${p.researched_at}` : ""}
      </p>
    </div>
  );
}
