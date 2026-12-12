"use client";

import { useRef, useState, useTransition } from "react";
import {
  BRAND_FONTS,
  BRAND_FONT_LABEL,
  LOGO_POSITIONS,
  LOGO_POSITION_LABEL,
  textOn,
  type BrandFont,
  type BrandKitView,
  type LogoPosition,
} from "@/lib/video/types";
import { removeBrandLogo, saveBrandKit, setBrandLogo } from "../../actions";
import { friendlyUploadError, uploadBrandLogo, validateLogoFile } from "../../lib/uploadVideo";
import { Toggle } from "../../_components/ProjectForm";
import { Card, inputCls, primaryBtn, secondaryBtn } from "../../_components/ui";
import { useDraft } from "../../_components/useDraft";

type Form = {
  watermark: boolean;
  logoPosition: LogoPosition;
  logoScale: number;
  logoOpacity: number;
  primaryColor: string | null;
  accentColor: string | null;
  font: BrandFont;
  endCard: boolean;
  endCardText: string;
  endCardS: number;
  endCardBg: string;
};

function fromKit(k: BrandKitView): Form {
  return {
    watermark: k.watermark,
    logoPosition: k.logo_position,
    logoScale: k.logo_scale,
    logoOpacity: k.logo_opacity,
    primaryColor: k.primary_color,
    accentColor: k.accent_color,
    font: k.font,
    endCard: k.end_card,
    endCardText: k.end_card_text,
    endCardS: k.end_card_s,
    endCardBg: k.end_card_bg,
  };
}

const HEX = /^#[0-9A-Fa-f]{6}$/;

// The client's look on every reel: logo, colours, font, closing card.
// Typed values are kept as a draft until saved (no secrets in here).
export default function BrandKitForm({ kit }: { kit: BrandKitView }) {
  const draft = useDraft<Form>(`video:brand-kit:${kit.client_id}`, fromKit(kit));
  const form = draft.value;
  const set = (patch: Partial<Form>) => draft.set({ ...form, ...patch });
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [uploading, setUploading] = useState(false);
  const [showCard, setShowCard] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const colourError =
    (form.primaryColor && !HEX.test(form.primaryColor)) ||
    (form.accentColor && !HEX.test(form.accentColor)) ||
    !HEX.test(form.endCardBg)
      ? "Colours look like #1A2B3C"
      : null;

  async function onLogo(file: File | undefined) {
    if (!file) return;
    const bad = validateLogoFile(file);
    if (bad) {
      setMsg(bad);
      return;
    }
    setUploading(true);
    setMsg(null);
    try {
      const path = await uploadBrandLogo(file, kit.client_id);
      const r = await setBrandLogo({ clientId: kit.client_id, storagePath: path });
      setMsg(r.ok ? "Logo saved" : r.error);
    } catch (err) {
      setMsg(friendlyUploadError(err));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  return (
    <Card className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold">Brand kit</h2>
          <p className="text-sm text-zinc-500">
            Logo, colours and font on every reel for this client. Projects can turn branding off.
          </p>
        </div>
        {draft.restored && (
          <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-xs text-amber-800 ring-1 ring-amber-200">
            Unsaved changes restored
          </span>
        )}
      </div>

      <div className="grid gap-6 md:grid-cols-[1fr_auto]">
        <div className="space-y-5">
          {/* Logo */}
          <div className="space-y-2">
            <span className="text-sm font-medium">Logo</span>
            <div className="flex flex-wrap items-center gap-3">
              {kit.logo_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={kit.logo_url}
                  alt="Client logo"
                  className="h-14 max-w-40 rounded-lg border border-zinc-200 bg-[repeating-conic-gradient(#f4f4f5_0_25%,#fff_0_50%)] bg-[length:12px_12px] object-contain p-1"
                />
              ) : (
                <span className="text-sm text-zinc-500">No logo yet.</span>
              )}
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => onLogo(e.target.files?.[0])}
              />
              <button className={secondaryBtn} disabled={uploading || pending} onClick={() => fileRef.current?.click()}>
                {uploading ? "Uploading…" : kit.logo_url ? "Replace logo" : "Upload logo"}
              </button>
              {kit.logo_url && (
                <button
                  className={secondaryBtn}
                  disabled={uploading || pending}
                  onClick={() => {
                    if (!confirm("Remove this client's logo? Reels made from now on won't show it.")) return;
                    start(async () => {
                      const r = await removeBrandLogo(kit.client_id);
                      setMsg(r.ok ? "Logo removed" : r.error);
                    });
                  }}
                >
                  Remove
                </button>
              )}
            </div>
            <p className="text-xs text-zinc-500">A PNG with a transparent background looks best. Up to 10 MB.</p>
          </div>

          <Toggle
            checked={form.watermark}
            onChange={(v) => set({ watermark: v })}
            label="Show the logo in a corner"
            hint="Kept clear of the app's buttons and captions."
          />
          {form.watermark && (
            <div className="grid gap-4 sm:grid-cols-3">
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Corner</span>
                <select
                  className={inputCls}
                  value={form.logoPosition}
                  onChange={(e) => set({ logoPosition: e.target.value as LogoPosition })}
                >
                  {LOGO_POSITIONS.map((p) => (
                    <option key={p} value={p}>
                      {LOGO_POSITION_LABEL[p]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Size · {Math.round(form.logoScale * 100)}% of width</span>
                <input
                  type="range"
                  min={0.08}
                  max={0.35}
                  step={0.01}
                  className="w-full"
                  value={form.logoScale}
                  onChange={(e) => set({ logoScale: Number(e.target.value) })}
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Opacity · {Math.round(form.logoOpacity * 100)}%</span>
                <input
                  type="range"
                  min={0.2}
                  max={1}
                  step={0.05}
                  className="w-full"
                  value={form.logoOpacity}
                  onChange={(e) => set({ logoOpacity: Number(e.target.value) })}
                />
              </label>
            </div>
          )}

          {/* Colours + font */}
          <div className="grid gap-4 sm:grid-cols-2">
            <ColourField
              label="Brand colour"
              hint="Boxes behind on-screen text and boxed captions"
              value={form.primaryColor}
              onChange={(v) => set({ primaryColor: v })}
            />
            <ColourField
              label="Highlight colour"
              hint="The word being said, in word-by-word captions"
              value={form.accentColor}
              onChange={(v) => set({ accentColor: v })}
            />
          </div>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Font</span>
            <select className={inputCls} value={form.font} onChange={(e) => set({ font: e.target.value as BrandFont })}>
              {BRAND_FONTS.map((f) => (
                <option key={f} value={f}>
                  {BRAND_FONT_LABEL[f]}
                </option>
              ))}
            </select>
            <span className="block text-xs text-zinc-500">Used for on-screen text, captions and the end card.</span>
          </label>

          {/* End card */}
          <Toggle
            checked={form.endCard}
            onChange={(v) => set({ endCard: v })}
            label="Finish with an end card"
            hint="A short closing screen with the logo and a line of text."
          />
          {form.endCard && (
            <div className="grid gap-4 sm:grid-cols-[1fr_auto_auto]">
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Line of text</span>
                <input
                  className={inputCls}
                  maxLength={120}
                  placeholder="e.g. @guestlist · Book now"
                  value={form.endCardText}
                  onChange={(e) => set({ endCardText: e.target.value })}
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Length</span>
                <select
                  className={inputCls}
                  value={form.endCardS}
                  onChange={(e) => set({ endCardS: Number(e.target.value) })}
                >
                  {[1, 1.5, 2, 2.5, 3, 4, 5].map((s) => (
                    <option key={s} value={s}>
                      {s} s
                    </option>
                  ))}
                </select>
              </label>
              <ColourField
                label="Background"
                value={form.endCardBg}
                onChange={(v) => set({ endCardBg: v ?? "#000000" })}
                required
              />
            </div>
          )}
          {form.endCard && !kit.logo_url && !form.endCardText.trim() && (
            <p className="text-xs text-amber-700">Add a logo or a line of text, or the end card is skipped.</p>
          )}
        </div>

        <Preview kit={kit} form={form} showCard={showCard && form.endCard} onToggle={() => setShowCard((v) => !v)} />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          className={primaryBtn}
          disabled={pending || uploading || Boolean(colourError)}
          onClick={() =>
            start(async () => {
              const r = await saveBrandKit({ clientId: kit.client_id, ...form });
              if (r.ok) {
                draft.clear();
                setMsg("Saved. New and remade reels use it.");
              } else setMsg(r.error);
            })
          }
        >
          {pending ? "Saving…" : "Save brand kit"}
        </button>
        {draft.dirty && (
          <button className={secondaryBtn} disabled={pending} onClick={() => draft.clear()}>
            Discard changes
          </button>
        )}
        {(colourError || msg) && <span className="text-sm text-zinc-500">{colourError ?? msg}</span>}
      </div>
    </Card>
  );
}

function ColourField({
  label,
  hint,
  value,
  onChange,
  required = false,
}: {
  label: string;
  hint?: string;
  value: string | null;
  onChange: (v: string | null) => void;
  required?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <span className="text-sm font-medium">{label}</span>
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={label}
          className="h-9 w-11 cursor-pointer rounded-lg border border-zinc-300 bg-white p-0.5"
          value={value && HEX.test(value) ? value : "#000000"}
          onChange={(e) => onChange(e.target.value.toUpperCase())}
        />
        <input
          className={`${inputCls} w-28 font-mono uppercase`}
          placeholder={required ? "#000000" : "None"}
          maxLength={7}
          value={value ?? ""}
          onChange={(e) => {
            const v = e.target.value.trim();
            onChange(v === "" && !required ? null : v.startsWith("#") ? v : `#${v}`);
          }}
        />
        {value && !required && (
          <button type="button" className="text-xs text-zinc-500 hover:text-zinc-900" onClick={() => onChange(null)}>
            Clear
          </button>
        )}
      </div>
      {hint && <span className="block text-xs text-zinc-500">{hint}</span>}
    </div>
  );
}

// Rough phone-shaped preview of where things sit. The real fonts are only on
// the render worker, so the preview shows layout and colour, not the typeface.
function Preview({
  kit,
  form,
  showCard,
  onToggle,
}: {
  kit: BrandKitView;
  form: Form;
  showCard: boolean;
  onToggle: () => void;
}) {
  const W = 162;
  const H = 288;
  const ok = (v: string | null) => (v && HEX.test(v) ? v : null);
  const primary = ok(form.primaryColor);
  const accent = ok(form.accentColor) ?? "#FFE500";
  const bg = ok(form.endCardBg) ?? "#000000";
  const logoW = Math.round(W * form.logoScale);
  const mx = Math.round(W * 0.045);
  const pos: React.CSSProperties = {
    width: logoW,
    opacity: form.logoOpacity,
    ...(form.logoPosition.startsWith("top") ? { top: Math.round(H * 0.06) } : { bottom: Math.round(H * 0.22) }),
    ...(form.logoPosition.endsWith("left") ? { left: mx } : { right: mx }),
  };
  return (
    <div className="space-y-2">
      <div
        className="relative overflow-hidden rounded-xl shadow-inner"
        style={{
          width: W,
          height: H,
          background: showCard ? bg : "linear-gradient(160deg,#a1a1aa 0%,#52525b 55%,#27272a 100%)",
        }}
      >
        {showCard ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-3 text-center">
            {kit.logo_url && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={kit.logo_url} alt="" style={{ width: W * 0.42 }} className="object-contain" />
            )}
            {form.endCardText.trim() && (
              <span className="text-[11px] font-bold leading-tight" style={{ color: textOn(bg) }}>
                {form.endCardText}
              </span>
            )}
          </div>
        ) : (
          <>
            <span
              className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap px-2 py-1 text-[11px] font-bold"
              style={{
                top: H * 0.16,
                background: primary ?? "rgba(0,0,0,0.45)",
                color: primary ? textOn(primary) : "#fff",
              }}
            >
              Fresh this week
            </span>
            <span
              className="absolute inset-x-0 text-center text-[10px] font-extrabold uppercase text-white"
              style={{ bottom: H * 0.3, textShadow: "0 0 2px #000,0 0 2px #000" }}
            >
              come <span style={{ color: accent }}>and</span> taste
            </span>
            {form.watermark &&
              (kit.logo_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={kit.logo_url} alt="" className="absolute object-contain" style={pos} />
              ) : (
                <span
                  className="absolute rounded border border-dashed border-white/70 text-center text-[8px] leading-4 text-white/80"
                  style={pos}
                >
                  logo
                </span>
              ))}
          </>
        )}
      </div>
      {form.endCard && (
        <button type="button" className="text-xs font-medium text-zinc-600 hover:text-zinc-900" onClick={onToggle}>
          {showCard ? "Show a shot" : "Show the end card"}
        </button>
      )}
    </div>
  );
}
