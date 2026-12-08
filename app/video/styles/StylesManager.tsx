"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { clearDraft, readDraft, writeDraft } from "@/lib/draft-storage";
import type { StylePreset } from "@/lib/video/types";
import { saveStylePreset, setStylePresetActive } from "../actions";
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
};

const EMPTY: Draft = { id: null, name: "", description: "", pace: "medium", avgShotS: 2.5, exampleUrl: "", isTrend: true };
const KEY = "video:style-preset";

export default function StylesManager({ presets }: { presets: StylePreset[] }) {
  const [editing, setEditing] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const hydrated = useRef(false);

  useEffect(() => {
    const d = readDraft<Draft>(KEY);
    if (d) setEditing(d);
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
    });

  return (
    <div className="space-y-4">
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
        {presets.map((p) => (
          <div key={p.id} className={`flex items-start justify-between gap-4 px-5 py-4 ${p.active ? "" : "opacity-50"}`}>
            <div className="min-w-0">
              <div className="flex items-center gap-2 font-medium">
                {p.name}
                {p.is_trend && <Pill tone="amber">Trend</Pill>}
                {!p.active && <Pill>Hidden</Pill>}
              </div>
              <div className="mt-0.5 text-sm text-zinc-500">{p.description}</div>
              <div className="mt-1 text-xs text-zinc-400">
                {p.pace} pace · ~{Number(p.avg_shot_s)}s shots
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
    </div>
  );
}
