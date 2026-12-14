"""On-screen text styling: fonts with real weights, size, colour, background,
letter spacing, line height, position and case.

A reel's `settings.text_style` sets the story text for the whole reel; a
shot's `text_overlay.style` overrides any part of it for that shot. Missing
values come from the look (box / shadow / outline), the brand kit (font,
box colour) and the style recipe's font. Spoken captions have their own,
separate `settings.caption_text`.

Story text is drawn with Pillow into a transparent full-frame PNG (letter
spacing and line height need more than FFmpeg's drawtext offers) and laid
over the shot. The web editor's live preview follows the same rules
(lib/video/textStyle.ts), so the two match.
"""

from __future__ import annotations

import os
from dataclasses import asdict, dataclass

from .brand import DEJAVU, FONTS_DIR, hex_colour

# key → (label, weights available). Files: FONTS_DIR/<key>-<weight>.ttf,
# made by fonts_setup.py; family name "GL <key> <weight>" for captions.
FONTS: dict[str, tuple[str, tuple[int, ...]]] = {
    "classic": ("Classic sans (DejaVu Sans)", (400, 700)),
    "poppins": ("Poppins", (400, 500, 700, 900)),
    "montserrat": ("Montserrat", (400, 500, 700, 900)),
    "inter": ("Inter", (400, 500, 700, 900)),
    "oswald": ("Oswald (condensed)", (400, 500, 700)),
    "playfair": ("Playfair Display (serif)", (400, 500, 700, 900)),
    "anton": ("Anton (tall condensed)", (400,)),
    "bebas": ("Bebas Neue (all caps)", (400,)),
    "archivo": ("Archivo Black (heavy)", (400,)),
    "serif": ("DM Serif Display", (400,)),
}
WEIGHTS = (400, 500, 700, 900)
BACKGROUNDS = ("box", "shadow", "outline", "none")
POSITIONS = ("top", "middle", "bottom")
CASES = ("normal", "upper")
CAPTION_POSITIONS = ("bottom", "middle", "top")

SIZE_RANGE = (0.6, 1.8)
SPACING_RANGE = (-0.05, 0.3)     # em
LINE_HEIGHT_RANGE = (0.9, 2.0)   # × font size
MAX_LINES = 4

# The look's text style → background.
LOOK_BACKGROUND = {"bold_box": "box", "clean": "shadow", "outline": "outline"}


def _clamp(v, lo: float, hi: float, default: float) -> float:
    try:
        return max(lo, min(hi, float(v)))
    except (TypeError, ValueError):
        return default


def nearest_weight(font: str, weight) -> int:
    """The closest weight this font actually has."""
    have = FONTS.get(font, FONTS["classic"])[1]
    try:
        w = int(weight)
    except (TypeError, ValueError):
        w = 700
    return min(have, key=lambda x: (abs(x - w), -x))


def font_path(font: str, weight) -> str | None:
    """The file for a font at (the nearest available) weight; DejaVu if missing."""
    key = font if font in FONTS else "classic"
    path = os.path.join(FONTS_DIR, f"{key}-{nearest_weight(key, weight)}.ttf")
    if os.path.exists(path):
        return path
    return next((p for p in [os.environ.get("VIDEO_FONT", ""), *DEJAVU] if p and os.path.exists(p)), None)


def caption_family(font: str, weight) -> tuple[str, bool]:
    """(libass family name, bold flag) for captions."""
    key = font if font in FONTS else "classic"
    w = nearest_weight(key, weight)
    if os.path.exists(os.path.join(FONTS_DIR, f"{key}-{w}.ttf")):
        return f"GL {key} {w}", False
    return "DejaVu Sans", w >= 600


@dataclass
class TextStyle:
    font: str = "classic"
    weight: int = 700
    size: float = 1.0
    letter_spacing: float = 0.0
    line_height: float = 1.25
    colour: str = "#FFFFFF"
    background: str = "box"
    box_colour: str = "#000000"
    box_opacity: float = 0.45
    position: str | None = None   # None = automatic (opening top, closing bottom)
    case: str = "normal"


def clean(raw: object) -> dict:
    """Only the valid, known parts of a style a person or the AI set."""
    if not isinstance(raw, dict):
        return {}
    out: dict = {}
    if raw.get("font") in FONTS:
        out["font"] = raw["font"]
    if raw.get("weight") is not None:
        try:
            out["weight"] = int(raw["weight"])
        except (TypeError, ValueError):
            pass
    for key, (lo, hi) in (("size", SIZE_RANGE), ("letter_spacing", SPACING_RANGE),
                          ("line_height", LINE_HEIGHT_RANGE)):
        if raw.get(key) is not None:
            try:
                out[key] = round(max(lo, min(hi, float(raw[key]))), 3)
            except (TypeError, ValueError):
                pass
    for key in ("colour", "box_colour"):
        c = hex_colour(raw.get(key))
        if c:
            out[key] = c
    if raw.get("box_opacity") is not None:
        out["box_opacity"] = _clamp(raw["box_opacity"], 0.0, 1.0, 0.45)
    if raw.get("background") in BACKGROUNDS:
        out["background"] = raw["background"]
    if raw.get("position") in POSITIONS:
        out["position"] = raw["position"]
    if raw.get("case") in CASES:
        out["case"] = raw["case"]
    return out


def resolve(look_text_style: str = "bold_box", brand=None, recipe_font: str | None = None,
            reel: object = None, shot: object = None) -> TextStyle:
    """Defaults ← look ← brand ← recipe font ← reel ← shot."""
    s = TextStyle(background=LOOK_BACKGROUND.get(look_text_style, "box"))
    if brand is not None:
        if getattr(brand, "font", None) in FONTS:
            s.font = brand.font
        if getattr(brand, "primary", None) and s.background == "box":
            from .brand import text_on

            s.box_colour, s.box_opacity, s.colour = brand.primary, 0.88, text_on(brand.primary)
    if recipe_font in FONTS and (brand is None or getattr(brand, "font", "classic") == "classic"):
        s.font = recipe_font
    for layer in (clean(reel), clean(shot)):
        for k, v in layer.items():
            setattr(s, k, v)
    s.weight = nearest_weight(s.font, s.weight)
    return s


def as_dict(s: TextStyle) -> dict:
    return asdict(s)


# ── drawing ────────────────────────────────────────────────────────────────


def base_size(out_w: int, out_h: int) -> float:
    return out_w * (0.068 if out_w < out_h else 0.045)


def _line_width(font, text: str, spacing: float) -> float:
    if not text:
        return 0.0
    if not spacing:
        return font.getlength(text)
    return sum(font.getlength(ch) for ch in text) + spacing * (len(text) - 1)


def wrap(font, text: str, max_w: float, spacing: float) -> list[str]:
    """Greedy word wrap to `max_w` pixels, at most MAX_LINES lines (the last
    one gets an ellipsis if text is cut)."""
    words = text.split()
    lines: list[str] = []
    cur = ""
    for w in words:
        trial = f"{cur} {w}".strip()
        if cur and _line_width(font, trial, spacing) > max_w:
            lines.append(cur)
            cur = w
        else:
            cur = trial
    if cur:
        lines.append(cur)
    if len(lines) > MAX_LINES:
        lines = lines[:MAX_LINES]
        lines[-1] = lines[-1].rstrip(".,;: ") + "…"
    return lines


def _draw_line(draw, xy, text: str, font, fill, spacing: float, **kw) -> None:
    x, y = xy
    if not spacing:
        draw.text((x, y), text, font=font, fill=fill, **kw)
        return
    for ch in text:
        draw.text((x, y), ch, font=font, fill=fill, **kw)
        x += font.getlength(ch) + spacing


def _rgba(hex_: str, opacity: float = 1.0) -> tuple[int, int, int, int]:
    h = hex_.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), max(0, min(255, round(opacity * 255)))


def render_png(text: str, style: TextStyle, out_w: int, out_h: int, pos: str, path: str) -> bool:
    """Draw `text` in `style` onto a transparent out_w×out_h PNG. `pos` is the
    automatic position ("top"/"bottom") used when the style doesn't set one.
    False when there's nothing to draw or no font."""
    from PIL import Image, ImageDraw, ImageFilter, ImageFont

    text = " ".join(text.split())
    if style.case == "upper":
        text = text.upper()
    file = font_path(style.font, style.weight)
    if not text or not file:
        return False
    size = max(8, round(base_size(out_w, out_h) * style.size))
    font = ImageFont.truetype(file, size)
    spacing = style.letter_spacing * size
    lines = wrap(font, text, out_w * 0.84, spacing)
    asc, desc = font.getmetrics()
    line_h = size * style.line_height
    block_h = line_h * (len(lines) - 1) + asc + desc
    widths = [_line_width(font, ln, spacing) for ln in lines]
    block_w = max(widths)

    where = style.position or pos
    top = {"top": out_h * 0.16, "middle": (out_h - block_h) / 2, "bottom": out_h * 0.70}.get(where, out_h * 0.16)
    top = max(size * 0.6, min(out_h - block_h - size * 0.6, top))

    img = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    if style.background == "box":
        pad = size * 0.45
        draw.rounded_rectangle(
            ((out_w - block_w) / 2 - pad, top - pad * 0.7, (out_w + block_w) / 2 + pad, top + block_h + pad * 0.7),
            radius=size * 0.25, fill=_rgba(style.box_colour, style.box_opacity))
    if style.background == "shadow":
        shadow = Image.new("RGBA", img.size, (0, 0, 0, 0))
        sd = ImageDraw.Draw(shadow)
        off = max(2, size // 16)
        for i, ln in enumerate(lines):
            _draw_line(sd, ((out_w - widths[i]) / 2 + off, top + i * line_h + off), ln, font, (0, 0, 0, 150), spacing)
        img = Image.alpha_composite(img, shadow.filter(ImageFilter.GaussianBlur(max(1, size // 20))))
        draw = ImageDraw.Draw(img)
    stroke = {"stroke_width": max(2, size // 14), "stroke_fill": (0, 0, 0, 220)} if style.background == "outline" else {}
    for i, ln in enumerate(lines):
        _draw_line(draw, ((out_w - widths[i]) / 2, top + i * line_h), ln, font, _rgba(style.colour), spacing, **stroke)
    img.save(path, "PNG")
    return True
