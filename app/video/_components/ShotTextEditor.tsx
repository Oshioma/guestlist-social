"use client";

import { useTransition, useState } from "react";
import { ROLE_LABEL, type ReelView } from "@/lib/video/types";
import { saveShotTexts } from "../actions";
import { useDraft } from "./useDraft";

export const SHOT_TEXT_MAX = 80;

// What the made video shows over each shot, worked out the same way the
// worker does: in a story reel each shot's own line, otherwise the opening
// line over the first shot and the call to action over the last.
export function shotTexts(reel: ReelView): string[] {
  const story = reel.settings.text_mode === "story";
  const hook = (reel.settings.hook_text ?? "").trim();
  const cta = (reel.settings.cta_text ?? "").trim();
  const last = reel.shots.length - 1;
  return reel.shots.map((s, i) => {
    if (story && s.text) return s.text;
    if (i === 0 && hook) return hook;
    if (i === last && cta) return cta;
    return "";
  });
}

type Saved = { show: boolean; texts: Record<string, string> };

// Every shot's on-screen text at a glance, each one editable in place.
// Typed-but-unsaved text survives a refresh (useDraft).
export default function ShotTextEditor({
  reel,
  busy,
  thumbnails = true,
  onError,
}: {
  reel: ReelView;
  busy: boolean;
  thumbnails?: boolean;
  onError?: (e: string) => void;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const lines = shotTexts(reel);
  const saved: Saved = {
    show: Boolean(reel.settings.show_text),
    texts: Object.fromEntries(reel.shots.map((s, i) => [s.id, lines[i]])),
  };
  const draft = useDraft<Saved>(`video-shot-text:${reel.id}`, saved);
  const value = draft.value;
  const textFor = (id: string) => value.texts[id] ?? saved.texts[id] ?? "";
  const changes = reel.shots.filter((s) => textFor(s.id).trim() !== (saved.texts[s.id] ?? "")).length;
  const dirty = changes > 0 || value.show !== saved.show;
  const disabled = busy || pending;
  const last = reel.shots.length - 1;

  function save(remake: boolean) {
    start(async () => {
      setError(null);
      const r = await saveShotTexts({
        reelId: reel.id,
        showText: value.show,
        texts: reel.shots.map((s) => ({ decisionId: s.id, text: textFor(s.id).trim() })),
        remake,
      });
      if (!r.ok) {
        setError(r.error);
        onError?.(r.error);
      } else draft.clear();
    });
  }

  if (reel.shots.length === 0) return null;

  return (
    <div className="space-y-3 rounded-2xl border border-zinc-200 bg-white px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-lg font-semibold">On-screen text</span>
        <label className="flex items-center gap-2 text-base">
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={value.show}
            disabled={disabled}
            onChange={(e) => draft.set({ ...value, show: e.target.checked })}
          />
          Show text on the video
        </label>
      </div>
      {draft.restored && <p className="text-sm text-amber-700">Restored your unsaved text.</p>}
      {!value.show && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-base text-amber-900">
          Text is hidden on the video. Tick <b>Show text on the video</b> to show it.
        </p>
      )}

      <ol className={`space-y-2 ${value.show ? "" : "opacity-60"}`}>
        {reel.shots.map((s, i) => {
          const label =
            s.beat ?? (i === 0 ? "Opening" : i === last ? "Closing" : s.role ? ROLE_LABEL[s.role] ?? null : null);
          const text = textFor(s.id);
          return (
            <li key={s.id} className="flex items-center gap-3">
              <span className="w-6 shrink-0 text-right text-base tabular-nums text-zinc-400">{i + 1}</span>
              {thumbnails && (
                <span className="h-12 w-20 shrink-0 overflow-hidden rounded-lg bg-zinc-100">
                  {s.thumbnail_url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={s.thumbnail_url} alt="" loading="lazy" className="h-full w-full object-cover" />
                  )}
                </span>
              )}
              <div className="min-w-0 flex-1">
                {label && <span className="block text-sm font-medium text-zinc-500">{label}</span>}
                <input
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-base text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-500 focus:outline-none disabled:bg-zinc-50"
                  value={text}
                  maxLength={SHOT_TEXT_MAX}
                  disabled={disabled}
                  placeholder="No text on this shot"
                  aria-label={`Text on shot ${i + 1}`}
                  // Typing text means you want to see it: switch text on.
                  onChange={(e) =>
                    draft.set({ ...value, show: value.show || e.target.value.trim() !== "", texts: { ...value.texts, [s.id]: e.target.value } })
                  }
                />
              </div>
              <span className="w-12 shrink-0 text-right text-sm tabular-nums text-zinc-400">
                {text.length ? `${text.length}/${SHOT_TEXT_MAX}` : ""}
              </span>
            </li>
          );
        })}
      </ol>

      {error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <button
          className="rounded-xl bg-zinc-900 px-4 py-2 text-base font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
          disabled={disabled || !dirty}
          onClick={() => save(true)}
        >
          {pending ? "Saving…" : `Save & make again${changes ? ` (${changes})` : ""}`}
        </button>
        <button
          className="rounded-xl border border-zinc-200 px-4 py-2 text-base font-medium text-zinc-800 hover:border-zinc-400 disabled:opacity-40"
          disabled={disabled || !dirty}
          onClick={() => save(false)}
        >
          Save only
        </button>
        {dirty && (
          <button className="text-base text-zinc-500 underline" disabled={pending} onClick={draft.clear}>
            Undo changes
          </button>
        )}
      </div>
    </div>
  );
}
