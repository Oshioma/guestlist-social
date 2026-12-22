"use client";

import { useState, useTransition } from "react";
import type { ReelView } from "@/lib/video/types";
import {
  BACKGROUNDS,
  BACKGROUND_LABEL,
  GOOGLE_FONTS_HREF,
  LINE_HEIGHT_RANGE,
  POSITIONS,
  POSITION_LABEL,
  SIZE_RANGE,
  SPACING_RANGE,
  TYPE_FONTS,
  TYPE_FONT_INFO,
  WEIGHT_LABEL,
  baseStyle,
  cleanStyle,
  resolveStyle,
  type FullTypeStyle,
  type TypeFont,
  type TypeStyle,
} from "@/lib/video/textStyle";
import { saveTextStyles } from "../actions";
import { shotTexts } from "./ShotTextEditor";
import { useDraft } from "./useDraft";

type Saved = { text: TypeStyle; caption: TypeStyle; shots: Record<string, TypeStyle> };
type Tab = "reel" | "shot" | "caption";

// Caption keys: captions keep their own background (the caption style), and
// wrap one short line at a time, so no line height or box here.
const CAPTION_KEYS: (keyof TypeStyle)[] = ["font", "weight", "size", "letter_spacing", "colour", "position", "case"];

const PREVIEW: Record<string, { w: number; h: number }> = {
  "9:16": { w: 270, h: 480 },
  "1:1": { w: 360, h: 360 },
  "16:9": { w: 480, h: 270 },
};

const sorted = (s: TypeStyle) => JSON.stringify(Object.entries(cleanStyle(s)).sort(([a], [b]) => a.localeCompare(b)));

// Font, weight (bold etc.), size, colour, background, letter spacing, line
// height, position and capitals for the reel's text, with a live preview.
// Story text is set for the whole reel and can be changed for any one shot;
// spoken captions have their own, separate settings. Unsaved changes survive
// a refresh (useDraft).
export default function TextStylePanel({ reel, busy }: { reel: ReelView; busy: boolean }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("reel");
  const [shotIdx, setShotIdx] = useState(0);

  const saved: Saved = {
    text: cleanStyle(reel.settings.text_style),
    caption: cleanStyle(reel.settings.caption_text),
    shots: Object.fromEntries(reel.shots.filter((s) => s.style).map((s) => [s.id, s.style as TypeStyle])),
  };
  const draft = useDraft<Saved>(`video-text-style:${reel.id}`, saved);
  const v = draft.value;
  const disabled = busy || pending;

  const brand = reel.settings.branding_used;
  const base = baseStyle(reel.settings.look_used?.text_style, brand ? { font: brand.font, primary: brand.primary } : null);
  const captionBase: FullTypeStyle = { ...base, background: "none", position: "bottom", colour: "#FFFFFF" };

  const shots = reel.shots;
  const shot = shots[Math.min(shotIdx, Math.max(0, shots.length - 1))];
  const shotOwn = (shot && v.shots[shot.id]) || {};
  const lines = shotTexts(reel);
  const idx = shot ? shots.indexOf(shot) : 0;

  const layer: TypeStyle = tab === "reel" ? v.text : tab === "shot" ? shotOwn : v.caption;
  const full =
    tab === "caption"
      ? resolveStyle(captionBase, v.caption)
      : tab === "shot"
        ? resolveStyle(base, v.text, shotOwn)
        : resolveStyle(base, v.text);

  function set(patch: TypeStyle) {
    const next = { ...layer, ...patch };
    // A font change keeps the weight valid for that font.
    if (patch.font) next.weight = resolveStyle(base, { font: patch.font, weight: full.weight }).weight;
    if (tab === "reel") draft.set({ ...v, text: next });
    else if (tab === "caption") draft.set({ ...v, caption: next });
    else if (shot) draft.set({ ...v, shots: { ...v.shots, [shot.id]: next } });
  }

  function resetLayer() {
    if (tab === "reel") draft.set({ ...v, text: {} });
    else if (tab === "caption") draft.set({ ...v, caption: {} });
    else if (shot) {
      const rest = { ...v.shots };
      delete rest[shot.id];
      draft.set({ ...v, shots: rest });
    }
  }

  const changedShots = shots.filter((s) => sorted(v.shots[s.id] ?? {}) !== sorted(saved.shots[s.id] ?? {}));
  const dirty = sorted(v.text) !== sorted(saved.text) || sorted(v.caption) !== sorted(saved.caption) || changedShots.length > 0;
  const styledShots = shots.filter((s) => Object.keys(cleanStyle(v.shots[s.id])).length > 0).length;

  function save(remake: boolean) {
    start(async () => {
      setError(null);
      const r = await saveTextStyles({
        reelId: reel.id,
        text: cleanStyle(v.text),
        caption: cleanStyle(v.caption),
        shots: changedShots.map((s) => ({ decisionId: s.id, style: cleanStyle(v.shots[s.id]) })),
        remake,
      });
      if (!r.ok) setError(r.error);
      else draft.clear();
    });
  }

  if (shots.length === 0) return null;

  const show = (k: keyof TypeStyle) => tab !== "caption" || CAPTION_KEYS.includes(k);
  const sample = tab === "caption" ? "This is how your captions look" : lines[idx] || "Your text appears here";
  const autoPos = tab === "caption" ? "bottom" : idx > 0 && idx === shots.length - 1 ? "bottom" : "top";
  const label = "block text-base font-medium text-zinc-700";
  const select =
    "w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 text-base disabled:opacity-50 focus:border-zinc-500 focus:outline-none";
  const tabBtn = (t: Tab, text: string) => (
    <button
      key={t}
      type="button"
      onClick={() => setTab(t)}
      className={`rounded-lg px-3 py-1.5 text-base font-medium ${tab === t ? "bg-zinc-900 text-white" : "text-zinc-600 hover:bg-zinc-100"}`}
    >
      {text}
    </button>
  );

  return (
    <div className="space-y-4 rounded-2xl border border-zinc-200 bg-white px-5 py-4">
      {/* All the fonts, so the preview can switch instantly. */}
      <link rel="stylesheet" href={GOOGLE_FONTS_HREF} precedence="default" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-lg font-semibold">Text style</span>
        <div className="flex flex-wrap gap-1 rounded-xl bg-zinc-50 p-1">
          {tabBtn("reel", "Whole reel")}
          {tabBtn("shot", `One shot${styledShots ? ` (${styledShots} styled)` : ""}`)}
          {tabBtn("caption", "Captions")}
        </div>
      </div>
      {draft.restored && <p className="text-sm text-amber-700">Restored your unsaved style changes.</p>}
      {!reel.settings.show_text && tab !== "caption" && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-base text-amber-900">
          Text is switched off for this reel, so this style won&apos;t show yet. Tick <b>Show text on the video</b> in
          On-screen text above.
        </p>
      )}
      <p className="text-base text-zinc-500">
        {tab === "reel"
          ? "How the story text looks on every shot."
          : tab === "shot"
            ? "Change the look of one shot only. Anything you don't change here follows the whole reel."
            : "How the spoken captions look. These are separate from the story text."}
      </p>

      <div className="flex flex-col gap-5 md:flex-row">
        <div className="shrink-0">
          {tab === "shot" && (
            <select
              className={`${select} mb-2`}
              value={idx}
              onChange={(e) => setShotIdx(Number(e.target.value))}
              aria-label="Shot to style"
            >
              {shots.map((s, i) => (
                <option key={s.id} value={i}>
                  Shot {i + 1}
                  {lines[i] ? `: ${lines[i].slice(0, 30)}` : " (no text)"}
                  {Object.keys(cleanStyle(v.shots[s.id])).length ? " ✎" : ""}
                </option>
              ))}
            </select>
          )}
          <Preview
            aspect={reel.aspect_ratio}
            thumbnail={shot?.thumbnail_url ?? null}
            text={sample}
            style={full}
            autoPos={autoPos}
            caption={tab === "caption"}
          />
          <p className="mt-1 text-sm text-zinc-400">Live preview. The made video matches it closely.</p>
        </div>

        <div className="grid flex-1 content-start gap-4 sm:grid-cols-2">
          <label className="sm:col-span-2">
            <span className={label}>Font</span>
            <select
              className={select}
              value={full.font}
              disabled={disabled}
              onChange={(e) => set({ font: e.target.value as TypeFont })}
              style={{ fontFamily: TYPE_FONT_INFO[full.font].css }}
            >
              {TYPE_FONTS.map((f) => (
                <option key={f} value={f} style={{ fontFamily: TYPE_FONT_INFO[f].css }}>
                  {TYPE_FONT_INFO[f].label}
                </option>
              ))}
            </select>
          </label>

          <div className="sm:col-span-2">
            <span className={label}>Weight</span>
            <div className="mt-1 flex flex-wrap gap-2">
              {TYPE_FONT_INFO[full.font].weights.map((w) => (
                <button
                  key={w}
                  type="button"
                  disabled={disabled}
                  onClick={() => set({ weight: w })}
                  style={{ fontFamily: TYPE_FONT_INFO[full.font].css, fontWeight: w }}
                  className={`rounded-lg border px-3 py-1.5 text-base ${
                    full.weight === w ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-200 hover:border-zinc-400"
                  }`}
                >
                  {WEIGHT_LABEL[w] ?? w}
                </button>
              ))}
              {TYPE_FONT_INFO[full.font].weights.length === 1 && (
                <span className="self-center text-sm text-zinc-400">This font comes in one weight.</span>
              )}
            </div>
          </div>

          <Slider
            label="Size"
            value={full.size}
            range={SIZE_RANGE}
            step={0.05}
            show={(n) => `${Math.round(n * 100)}%`}
            disabled={disabled}
            onChange={(n) => set({ size: n })}
          />
          <Slider
            label="Letter spacing"
            value={full.letter_spacing}
            range={SPACING_RANGE}
            step={0.01}
            show={(n) => (n === 0 ? "Normal" : `${n > 0 ? "+" : ""}${Math.round(n * 100)}`)}
            disabled={disabled}
            onChange={(n) => set({ letter_spacing: n })}
          />
          {show("line_height") && (
            <Slider
              label="Line height"
              value={full.line_height}
              range={LINE_HEIGHT_RANGE}
              step={0.05}
              show={(n) => n.toFixed(2)}
              disabled={disabled}
              onChange={(n) => set({ line_height: n })}
            />
          )}

          <label>
            <span className={label}>Text colour</span>
            <span className="mt-1 flex items-center gap-2">
              <input
                type="color"
                className="h-10 w-14 cursor-pointer rounded border border-zinc-200"
                value={full.colour}
                disabled={disabled}
                onChange={(e) => set({ colour: e.target.value })}
              />
              <span className="text-base tabular-nums text-zinc-500">{full.colour.toUpperCase()}</span>
            </span>
          </label>

          {show("background") && (
            <label>
              <span className={label}>Behind the text</span>
              <select
                className={select}
                value={full.background}
                disabled={disabled}
                onChange={(e) => set({ background: e.target.value as FullTypeStyle["background"] })}
              >
                {BACKGROUNDS.map((b) => (
                  <option key={b} value={b}>
                    {BACKGROUND_LABEL[b]}
                  </option>
                ))}
              </select>
            </label>
          )}

          {show("box_colour") && full.background === "box" && (
            <>
              <label>
                <span className={label}>Box colour</span>
                <span className="mt-1 flex items-center gap-2">
                  <input
                    type="color"
                    className="h-10 w-14 cursor-pointer rounded border border-zinc-200"
                    value={full.box_colour}
                    disabled={disabled}
                    onChange={(e) => set({ box_colour: e.target.value })}
                  />
                  <span className="text-base tabular-nums text-zinc-500">{full.box_colour.toUpperCase()}</span>
                </span>
              </label>
              <Slider
                label="Box see-through"
                value={1 - full.box_opacity}
                range={[0, 1]}
                step={0.05}
                show={(n) => `${Math.round(n * 100)}%`}
                disabled={disabled}
                onChange={(n) => set({ box_opacity: Math.round((1 - n) * 100) / 100 })}
              />
            </>
          )}

          <label>
            <span className={label}>Position</span>
            <select
              className={select}
              value={full.position ?? ""}
              disabled={disabled}
              onChange={(e) => {
                const p = e.target.value as FullTypeStyle["position"] | "";
                if (p) set({ position: p });
                else {
                  const rest = { ...layer };
                  delete rest.position;
                  if (tab === "reel") draft.set({ ...v, text: rest });
                  else if (shot) draft.set({ ...v, shots: { ...v.shots, [shot.id]: rest } });
                }
              }}
            >
              {tab !== "caption" && <option value="">Automatic (opening at top, closing at bottom)</option>}
              {POSITIONS.map((p) => (
                <option key={p} value={p}>
                  {POSITION_LABEL[p]}
                </option>
              ))}
            </select>
          </label>

          <label className="flex items-center gap-2 self-end pb-2 text-base">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={full.case === "upper"}
              disabled={disabled}
              onChange={(e) => set({ case: e.target.checked ? "upper" : "normal" })}
            />
            ALL CAPITALS
          </label>
        </div>
      </div>

      {error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-base text-rose-700">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <button
          className="rounded-xl bg-zinc-900 px-4 py-2 text-base font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
          disabled={disabled || !dirty}
          onClick={() => save(true)}
        >
          {pending ? "Saving…" : "Save & make again"}
        </button>
        <button
          className="rounded-xl border border-zinc-200 px-4 py-2 text-base font-medium text-zinc-800 hover:border-zinc-400 disabled:opacity-40"
          disabled={disabled || !dirty}
          onClick={() => save(false)}
        >
          Save only
        </button>
        {Object.keys(cleanStyle(layer)).length > 0 && (
          <button className="text-base text-zinc-600 underline" disabled={disabled} onClick={resetLayer}>
            {tab === "shot" ? "Make this shot follow the reel" : "Back to the standard look"}
          </button>
        )}
        {dirty && (
          <button className="text-base text-zinc-500 underline" disabled={pending} onClick={draft.clear}>
            Undo changes
          </button>
        )}
      </div>
    </div>
  );
}

function Slider({
  label,
  value,
  range,
  step,
  show,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  range: readonly [number, number];
  step: number;
  show: (n: number) => string;
  disabled: boolean;
  onChange: (n: number) => void;
}) {
  return (
    <label>
      <span className="flex items-baseline justify-between text-base font-medium text-zinc-700">
        {label}
        <span className="text-sm tabular-nums text-zinc-500">{show(value)}</span>
      </span>
      <input
        type="range"
        className="mt-2 w-full accent-zinc-900"
        min={range[0]}
        max={range[1]}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Math.round(Number(e.target.value) * 1000) / 1000)}
      />
    </label>
  );
}

const rgba = (hex: string, a: number) => {
  const h = hex.replace("#", "");
  return `rgba(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)}, ${a})`;
};

// The shot with the text drawn the way the worker draws it (same sizes,
// spacing, box padding and positions, scaled to the preview).
function Preview({
  aspect,
  thumbnail,
  text,
  style,
  autoPos,
  caption,
}: {
  aspect: string;
  thumbnail: string | null;
  text: string;
  style: FullTypeStyle;
  autoPos: "top" | "bottom";
  caption: boolean;
}) {
  const { w, h } = PREVIEW[aspect] ?? PREVIEW["9:16"];
  const portrait = w < h;
  const size = w * (caption ? (portrait ? 0.075 : 0.05) : portrait ? 0.068 : 0.045) * style.size;
  const where = style.position ?? autoPos;
  const pad = size * 0.45;
  const font = TYPE_FONT_INFO[style.font];

  const textCss: React.CSSProperties = {
    fontFamily: font.css,
    fontWeight: style.weight,
    fontSize: size,
    letterSpacing: `${style.letter_spacing}em`,
    lineHeight: caption ? 1.2 : style.line_height,
    color: style.colour,
    textTransform: style.case === "upper" ? "uppercase" : "none",
    textAlign: "center",
    overflowWrap: "break-word",
  };
  if (caption || style.background === "outline") {
    const sw = Math.max(1.5, size / 14);
    textCss.WebkitTextStroke = `${sw * 2}px rgba(0,0,0,0.86)`;
    textCss.paintOrder = "stroke fill";
  }
  if (!caption && style.background === "shadow") {
    const off = Math.max(1, size / 16);
    textCss.textShadow = `${off}px ${off}px ${Math.max(1, size / 10)}px rgba(0,0,0,0.6)`;
  }
  const box: React.CSSProperties =
    !caption && style.background === "box"
      ? {
          background: rgba(style.box_colour, style.box_opacity),
          padding: `${pad * 0.7}px ${pad}px`,
          borderRadius: size * 0.25,
        }
      : {};

  const placeCss: React.CSSProperties = caption
    ? where === "middle"
      ? { top: "50%", transform: "translateY(-50%)" }
      : where === "top"
        ? { top: h * 0.12 }
        : { bottom: h * 0.3 }
    : where === "middle"
      ? { top: "50%", transform: "translateY(-50%)" }
      : { top: h * (where === "bottom" ? 0.7 : 0.16) };

  return (
    <div className="relative overflow-hidden rounded-xl bg-zinc-800" style={{ width: w, height: h }}>
      {thumbnail && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={thumbnail} alt="" className="absolute inset-0 h-full w-full object-cover" />
      )}
      <div className="absolute inset-x-0 flex justify-center" style={placeCss}>
        <div style={{ maxWidth: w * (caption ? 0.84 : 0.84 + (pad * 2) / w), ...box }}>
          <div style={textCss}>{text}</div>
        </div>
      </div>
    </div>
  );
}
