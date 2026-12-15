// On-screen text styling (font, weight, size, colour, background, letter
// spacing, line height, position, case). Mirrors worker/video/gl_video/
// textstyle.py so the editor's live preview matches what the worker draws.
//
// Story text: reel `settings.text_style`, overridden per shot by
// `text_overlay.style`. Spoken captions: reel `settings.caption_text`,
// independent of the story text.

export const TYPE_FONTS = [
  "classic",
  "poppins",
  "montserrat",
  "inter",
  "oswald",
  "playfair",
  "anton",
  "bebas",
  "archivo",
  "serif",
] as const;
export type TypeFont = (typeof TYPE_FONTS)[number];

export const TYPE_FONT_INFO: Record<
  TypeFont,
  { label: string; weights: number[]; css: string; google: string | null }
> = {
  classic: { label: "Classic sans (DejaVu Sans)", weights: [400, 700], css: "'DejaVu Sans', Verdana, sans-serif", google: null },
  poppins: { label: "Poppins", weights: [400, 500, 700, 900], css: "'Poppins', sans-serif", google: "Poppins:wght@400;500;700;900" },
  montserrat: { label: "Montserrat", weights: [400, 500, 700, 900], css: "'Montserrat', sans-serif", google: "Montserrat:wght@400;500;700;900" },
  inter: { label: "Inter", weights: [400, 500, 700, 900], css: "'Inter', sans-serif", google: "Inter:wght@400;500;700;900" },
  oswald: { label: "Oswald (condensed)", weights: [400, 500, 700], css: "'Oswald', sans-serif", google: "Oswald:wght@400;500;700" },
  playfair: { label: "Playfair Display (serif)", weights: [400, 500, 700, 900], css: "'Playfair Display', serif", google: "Playfair+Display:wght@400;500;700;900" },
  anton: { label: "Anton (tall condensed)", weights: [400], css: "'Anton', sans-serif", google: "Anton" },
  bebas: { label: "Bebas Neue (all caps)", weights: [400], css: "'Bebas Neue', sans-serif", google: "Bebas+Neue" },
  archivo: { label: "Archivo Black (heavy)", weights: [400], css: "'Archivo Black', sans-serif", google: "Archivo+Black" },
  serif: { label: "DM Serif Display", weights: [400], css: "'DM Serif Display', serif", google: "DM+Serif+Display" },
};

// One stylesheet for every font, so the preview can switch instantly.
export const GOOGLE_FONTS_HREF =
  "https://fonts.googleapis.com/css2?" +
  TYPE_FONTS.map((f) => TYPE_FONT_INFO[f].google)
    .filter(Boolean)
    .map((g) => `family=${g}`)
    .join("&") +
  "&display=swap";

export const WEIGHT_LABEL: Record<number, string> = { 400: "Regular", 500: "Medium", 700: "Bold", 900: "Black" };

export const BACKGROUNDS = ["box", "shadow", "outline", "none"] as const;
export type TypeBackground = (typeof BACKGROUNDS)[number];
export const BACKGROUND_LABEL: Record<TypeBackground, string> = {
  box: "Box behind",
  shadow: "Soft shadow",
  outline: "Outline",
  none: "Nothing",
};

export const POSITIONS = ["top", "middle", "bottom"] as const;
export type TypePosition = (typeof POSITIONS)[number];
export const POSITION_LABEL: Record<TypePosition, string> = { top: "Top", middle: "Middle", bottom: "Bottom" };

export const SIZE_RANGE = [0.6, 1.8] as const;
export const SPACING_RANGE = [-0.05, 0.3] as const; // em
export const LINE_HEIGHT_RANGE = [0.9, 2.0] as const; // × font size

// What a person set. Every key is optional: missing = from the layer below.
export type TypeStyle = {
  font?: TypeFont;
  weight?: number;
  size?: number;
  letter_spacing?: number;
  line_height?: number;
  colour?: string;
  background?: TypeBackground;
  box_colour?: string;
  box_opacity?: number;
  position?: TypePosition;
  case?: "normal" | "upper";
};

export type FullTypeStyle = Required<Omit<TypeStyle, "position">> & { position: TypePosition | null };

export const TYPE_DEFAULTS: FullTypeStyle = {
  font: "classic",
  weight: 700,
  size: 1,
  letter_spacing: 0,
  line_height: 1.25,
  colour: "#FFFFFF",
  background: "box",
  box_colour: "#000000",
  box_opacity: 0.45,
  position: null,
  case: "normal",
};

const clamp = (v: unknown, [lo, hi]: readonly [number, number]): number | undefined => {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || !Number.isFinite(n)) return undefined;
  return Math.round(Math.max(lo, Math.min(hi, n)) * 1000) / 1000;
};

export function hexColour(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) return `#${s.split("").map((c) => c + c).join("").toUpperCase()}`;
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toUpperCase()}`;
  return undefined;
}

// Only the valid, known parts of a style (same rules as the worker's clean()).
export function cleanStyle(raw: unknown): TypeStyle {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const out: TypeStyle = {};
  if (TYPE_FONTS.includes(r.font as TypeFont)) out.font = r.font as TypeFont;
  if (r.weight !== undefined && r.weight !== null && Number.isFinite(Number(r.weight))) {
    out.weight = Math.trunc(Number(r.weight));
  }
  const size = clamp(r.size, SIZE_RANGE);
  if (size !== undefined) out.size = size;
  const ls = clamp(r.letter_spacing, SPACING_RANGE);
  if (ls !== undefined) out.letter_spacing = ls;
  const lh = clamp(r.line_height, LINE_HEIGHT_RANGE);
  if (lh !== undefined) out.line_height = lh;
  const c = hexColour(r.colour);
  if (c) out.colour = c;
  const bc = hexColour(r.box_colour);
  if (bc) out.box_colour = bc;
  const bo = clamp(r.box_opacity, [0, 1]);
  if (bo !== undefined) out.box_opacity = bo;
  if (BACKGROUNDS.includes(r.background as TypeBackground)) out.background = r.background as TypeBackground;
  if (POSITIONS.includes(r.position as TypePosition)) out.position = r.position as TypePosition;
  if (r.case === "normal" || r.case === "upper") out.case = r.case;
  return out;
}

export function nearestWeight(font: TypeFont, weight: number): number {
  const have = TYPE_FONT_INFO[font]?.weights ?? TYPE_FONT_INFO.classic.weights;
  return [...have].sort((a, b) => Math.abs(a - weight) - Math.abs(b - weight) || b - a)[0];
}

function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const ch = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

export function textOn(bg: string): string {
  const lum = luminance(bg);
  return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? "#000000" : "#FFFFFF";
}

const LOOK_BACKGROUND: Record<string, TypeBackground> = { bold_box: "box", clean: "shadow", outline: "outline" };

// What the reel starts from before anyone styles it: the look's text style
// and the brand kit (font, box colour). Matches the worker's resolve().
export function baseStyle(look?: string | null, brand?: { font?: string | null; primary?: string | null } | null): FullTypeStyle {
  const s: FullTypeStyle = { ...TYPE_DEFAULTS, background: LOOK_BACKGROUND[look ?? ""] ?? "box" };
  if (brand?.font && TYPE_FONTS.includes(brand.font as TypeFont)) s.font = brand.font as TypeFont;
  const primary = hexColour(brand?.primary);
  if (primary && s.background === "box") {
    s.box_colour = primary;
    s.box_opacity = 0.88;
    s.colour = textOn(primary);
  }
  return s;
}

// base ← each layer in turn, weight snapped to one the font has.
export function resolveStyle(base: FullTypeStyle, ...layers: (TypeStyle | null | undefined)[]): FullTypeStyle {
  const s: FullTypeStyle = { ...base };
  for (const layer of layers) Object.assign(s, cleanStyle(layer));
  s.weight = nearestWeight(s.font, s.weight);
  return s;
}

// Drop keys equal to the base, so a saved style only holds real choices.
export function diffStyle(full: FullTypeStyle, base: FullTypeStyle): TypeStyle {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(full) as (keyof FullTypeStyle)[]) {
    if (full[k] !== base[k] && full[k] !== null) out[k] = full[k];
  }
  return out as TypeStyle;
}
