"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { clearDraft, readDraft, writeDraft } from "@/lib/draft-storage";
import { ASPECTS, TONES, type Aspect, type ClientVideoSettings } from "@/lib/video/types";
import { resetLearnedPreferences, saveClientVideoSettings } from "../../actions";
import { Toggle } from "../../_components/ProjectForm";
import { Card, Chip, inputCls, primaryBtn, secondaryBtn } from "../../_components/ui";

type State = {
  tone: string[];
  editingNotes: string;
  avoidNotes: string;
  defaultAspect: Aspect;
  defaultDurationS: number | null;
  keepNaturalAudio: boolean;
};

function initial(s: ClientVideoSettings): State {
  return {
    tone: s.tone ?? [],
    editingNotes: s.editing_notes ?? "",
    avoidNotes: s.avoid_notes ?? "",
    defaultAspect: s.default_aspect ?? "9:16",
    defaultDurationS: s.default_duration_s,
    keepNaturalAudio: s.keep_natural_audio ?? true,
  };
}

// Deliberately small: tone, free-text notes, exclusions and two defaults.
// Everything else (pace, shot types…) comes from the brief + style preset.
export default function ClientStyleForm({ settings }: { settings: ClientVideoSettings }) {
  const key = `video:client-style:${settings.client_id}`;
  const [form, setForm] = useState<State>(() => initial(settings));
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const hydrated = useRef(false);

  useEffect(() => {
    const d = readDraft<State>(key);
    if (d) setForm(d);
    hydrated.current = true;
  }, [key]);

  useEffect(() => {
    if (!hydrated.current) return;
    const t = setTimeout(() => writeDraft(key, form), 400);
    return () => clearTimeout(t);
  }, [form, key]);

  const learned = Object.entries(settings.learned ?? {});

  return (
    <Card className="space-y-5">
      <h2 className="text-base font-semibold">Video style</h2>

      <div className="space-y-1.5">
        <span className="text-sm font-medium">Tone</span>
        <div className="flex flex-wrap gap-2">
          {TONES.map((t) => (
            <Chip
              key={t}
              active={form.tone.includes(t)}
              onClick={() =>
                setForm((f) => ({ ...f, tone: f.tone.includes(t) ? f.tone.filter((x) => x !== t) : [...f.tone, t] }))
              }
            >
              {t}
            </Chip>
          ))}
        </div>
      </div>

      <label className="block space-y-1.5">
        <span className="text-sm font-medium">How should their videos look and feel?</span>
        <textarea
          className={`${inputCls} min-h-24`}
          placeholder="e.g. Warm, natural colour. Lots of close-ups. Slow, calm pacing. Keep the sound of the kitchen. No flashy transitions."
          value={form.editingNotes}
          maxLength={4000}
          onChange={(e) => setForm((f) => ({ ...f, editingNotes: e.target.value }))}
        />
      </label>

      <label className="block space-y-1.5">
        <span className="text-sm font-medium">Always avoid</span>
        <textarea
          className={`${inputCls} min-h-20`}
          placeholder="e.g. The old logo sign, the back office, staff who haven't consented, dark or blurry shots"
          value={form.avoidNotes}
          maxLength={4000}
          onChange={(e) => setForm((f) => ({ ...f, avoidNotes: e.target.value }))}
        />
      </label>

      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Usual shape</span>
          <select
            className={inputCls}
            value={form.defaultAspect}
            onChange={(e) => setForm((f) => ({ ...f, defaultAspect: e.target.value as Aspect }))}
          >
            {ASPECTS.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
        </label>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Usual length (seconds)</span>
          <input
            type="number"
            min={5}
            max={600}
            className={inputCls}
            placeholder="Let AI decide"
            value={form.defaultDurationS ?? ""}
            onChange={(e) =>
              setForm((f) => ({ ...f, defaultDurationS: e.target.value ? Math.max(5, Math.min(600, Number(e.target.value))) : null }))
            }
          />
        </label>
      </div>

      <Toggle
        checked={form.keepNaturalAudio}
        onChange={(v) => setForm((f) => ({ ...f, keepNaturalAudio: v }))}
        label="Keep natural sound from the footage"
      />

      <div className="flex items-center gap-3">
        <button
          className={primaryBtn}
          disabled={pending}
          onClick={() =>
            start(async () => {
              const r = await saveClientVideoSettings({ clientId: settings.client_id, ...form });
              if (r.ok) {
                clearDraft(key);
                setMsg("Saved");
              } else setMsg(r.error);
            })
          }
        >
          {pending ? "Saving…" : "Save style"}
        </button>
        {msg && <span className="text-sm text-zinc-500">{msg}</span>}
      </div>

      <div className="space-y-2 border-t border-zinc-100 pt-4">
        <h3 className="text-sm font-semibold">What we&apos;ve learned</h3>
        {learned.length === 0 ? (
          <p className="text-sm text-zinc-500">
            Nothing yet. As you trim, swap and remove shots, preferences for this client appear here.
          </p>
        ) : (
          <>
            <ul className="space-y-1 text-sm text-zinc-700">
              {learned.map(([k, v]) => (
                <li key={k}>· {k}: {typeof v === "string" ? v : JSON.stringify(v)}</li>
              ))}
            </ul>
            <button
              className={secondaryBtn}
              disabled={pending}
              onClick={() => {
                if (!confirm("Forget everything learned for this client?")) return;
                start(async () => {
                  const r = await resetLearnedPreferences(settings.client_id);
                  setMsg(r.ok ? "Learned preferences cleared" : r.error);
                });
              }}
            >
              Forget learned preferences
            </button>
          </>
        )}
      </div>
    </Card>
  );
}
