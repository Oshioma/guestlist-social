"""Client branding for rendered reels: a logo watermark, brand colours on
on-screen text and captions, a brand font, and an optional end card (logo +
a line such as the handle or a call to action).

Each client has one brand kit (video_brand_kits). A project turns branding
on or off (on by default) and a reel can override that. Without a kit, or
with branding off, reels look exactly as before.
"""

from __future__ import annotations

import os
import re
import subprocess
import textwrap
from dataclasses import dataclass

FONTS_DIR = os.environ.get("VIDEO_FONTS_DIR", "/opt/fonts")
DEJAVU = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
]

# key → (family name for captions, file in FONTS_DIR, bold in captions)
FONTS: dict[str, tuple[str, str, bool]] = {
    "classic": ("DejaVu Sans", "DejaVuSans-Bold.ttf", True),
    "poppins": ("Poppins", "Poppins-Bold.ttf", True),
    "anton": ("Anton", "Anton-Regular.ttf", False),
    "bebas": ("Bebas Neue", "BebasNeue-Regular.ttf", False),
    "archivo": ("Archivo Black", "ArchivoBlack-Regular.ttf", False),
    "serif": ("DM Serif Display", "DMSerifDisplay-Regular.ttf", False),
}
POSITIONS = ("top_left", "top_right", "bottom_left", "bottom_right")
_HEX = re.compile(r"^#?([0-9a-fA-F]{6})$")


def hex_colour(value: object) -> str | None:
    """'#RRGGBB' (upper case) or None. Pure."""
    m = _HEX.match(str(value or "").strip())
    return f"#{m.group(1).upper()}" if m else None


def _rgb(hex_: str) -> tuple[int, int, int]:
    h = hex_.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)


def luminance(hex_: str) -> float:
    """Relative luminance (WCAG), 0..1. Pure."""
    def lin(c: int) -> float:
        v = c / 255
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4
    r, g, b = _rgb(hex_)
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def text_on(bg: str) -> str:
    """Black or white, whichever reads better on `bg`. Pure."""
    lum = luminance(bg)
    return "#000000" if (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) else "#FFFFFF"


def ass_colour(hex_: str, alpha: float = 0.0) -> str:
    """ASS colour &HAABBGGRR; alpha 0 = solid, 1 = invisible. Pure."""
    r, g, b = _rgb(hex_)
    a = max(0, min(255, round(alpha * 255)))
    return f"&H{a:02X}{b:02X}{g:02X}{r:02X}"


def ff_colour(hex_: str, opacity: float = 1.0) -> str:
    """FFmpeg colour 0xRRGGBB@opacity. Pure."""
    return f"0x{hex_.lstrip('#').upper()}@{max(0.0, min(1.0, opacity)):.2f}"


def font_file(key: str) -> str | None:
    """Path to the font's file, falling back to DejaVu Sans Bold."""
    _, file, _ = FONTS.get(key, FONTS["classic"])
    path = os.path.join(FONTS_DIR, file)
    if os.path.exists(path):
        return path
    return next((p for p in [os.environ.get("VIDEO_FONT", ""), *DEJAVU] if p and os.path.exists(p)), None)


def font_family(key: str) -> tuple[str, bool]:
    """(family, bold) for captions; DejaVu Sans when the font isn't installed."""
    family, file, bold = FONTS.get(key, FONTS["classic"])
    if key != "classic" and not os.path.exists(os.path.join(FONTS_DIR, file)):
        return FONTS["classic"][0], True
    return family, bold


@dataclass
class Brand:
    font: str = "classic"
    primary: str | None = None      # on-screen text boxes, boxed captions
    accent: str | None = None       # word highlight in "word by word" captions
    logo: str | None = None         # local path to the logo image
    watermark: bool = False         # logo in the corner throughout
    position: str = "top_right"
    scale: float = 0.18             # logo width as a share of the video width
    opacity: float = 0.85
    end_card: bool = False
    end_text: str = ""
    end_s: float = 2.0
    end_bg: str = "#000000"

    @property
    def has_end_card(self) -> bool:
        return self.end_card and bool(self.logo or self.end_text.strip())

    def summary(self) -> dict:
        return {"watermark": self.watermark, "font": self.font, "primary": self.primary, "accent": self.accent,
                "end_card": self.has_end_card}


def resolve_brand(kit: dict | None, logo_local: str | None = None) -> Brand | None:
    """Brand from a video_brand_kits row (values checked, so a bad row can't
    break a render). None when the kit has nothing to apply. Pure."""
    if not kit:
        return None

    def num(key: str, default: float, lo: float, hi: float) -> float:
        try:
            return max(lo, min(hi, float(kit.get(key, default))))
        except (TypeError, ValueError):
            return default

    b = Brand(
        font=kit.get("font") if kit.get("font") in FONTS else "classic",
        primary=hex_colour(kit.get("primary_color")),
        accent=hex_colour(kit.get("accent_color")),
        logo=logo_local or None,
        watermark=bool(logo_local) and bool(kit.get("watermark", True)),
        position=kit.get("logo_position") if kit.get("logo_position") in POSITIONS else "top_right",
        scale=num("logo_scale", 0.18, 0.08, 0.35),
        opacity=num("logo_opacity", 0.85, 0.2, 1.0),
        end_card=bool(kit.get("end_card")),
        end_text=str(kit.get("end_card_text") or "").strip()[:120],
        end_s=num("end_card_s", 2.0, 1.0, 5.0),
        end_bg=hex_colour(kit.get("end_card_bg")) or "#000000",
    )
    if not (b.watermark or b.has_end_card or b.primary or b.accent or b.font != "classic"):
        return None
    return b


def logo_xy(position: str, out_w: int, out_h: int) -> tuple[str, str]:
    """overlay x/y expressions. Keeps clear of the platform's top bar and,
    in portrait, of the caption/buttons area at the bottom. Pure."""
    portrait = out_w < out_h
    mx = round(out_w * 0.045)
    top = round(out_h * 0.06) if portrait else mx
    bottom = round(out_h * 0.22) if portrait else mx
    x = str(mx) if position.endswith("left") else f"W-w-{mx}"
    y = str(top) if position.startswith("top") else f"H-h-{bottom}"
    return x, y


def _run(cmd: list[str], what: str) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"{what} failed: {proc.stderr[-600:]}")


def prepare_logo(src: str, width: int, opacity: float, out_png: str) -> str:
    """Scale the logo to `width` px (at most 0.8×width tall, aspect kept) and
    bake in the opacity, so the final pass is a plain overlay."""
    w = max(16, int(width) // 2 * 2)
    h = max(16, int(width * 0.8) // 2 * 2)
    vf = (f"scale=w={w}:h={h}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,"
          f"colorchannelmixer=aa={max(0.0, min(1.0, opacity)):.3f}")
    _run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", src, "-frames:v", "1", "-vf", vf, out_png],
         "Preparing the logo")
    return out_png


def end_card(b: Brand, out_w: int, out_h: int, fps: int, audio_rate: int, out_path: str, workdir: str) -> float:
    """A short closing card: brand background, logo in the middle, the line
    of text below. Same encoding as the shots, so it joins like one."""
    dur = b.end_s
    inputs = ["-f", "lavfi", "-i", f"color=c={ff_colour(b.end_bg)}:s={out_w}x{out_h}:r={fps}:d={dur:.3f}",
              "-f", "lavfi", "-t", f"{dur:.3f}", "-i", f"anullsrc=r={audio_rate}:cl=stereo"]
    graph, v = [], "[0:v]"
    text = b.end_text.strip()
    if b.logo:
        logo = prepare_logo(b.logo, round(out_w * (0.42 if out_w < out_h else 0.26)), 1.0,
                            os.path.join(workdir, "endlogo.png"))
        inputs += ["-i", logo]
        y = "(H-h)/2-H*0.06" if text else "(H-h)/2"
        graph.append(f"{v}[2:v]overlay=x=(W-w)/2:y={y}[vl]")
        v = "[vl]"
    font = font_file(b.font)
    if text and font:
        path = os.path.join(workdir, "endcard.txt")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("\n".join(textwrap.wrap(text, 22 if out_w < out_h else 36)[:3]))
        size = int(out_w * (0.062 if out_w < out_h else 0.04))
        y = "H*0.56" if b.logo else "(h-text_h)/2"
        graph.append(f"{v}drawtext=fontfile={font}:textfile={path}:expansion=none:fontsize={size}"
                     f":fontcolor={ff_colour(text_on(b.end_bg))}:line_spacing={size // 4}"
                     f":x=(w-text_w)/2:y={y}[vt]")
        v = "[vt]"
    graph.append(f"{v}fade=t=in:d={min(0.35, dur / 3):.3f},format=yuv420p[vout]")
    _run(["ffmpeg", "-nostdin", "-y", "-v", "error", *inputs, "-filter_complex", ";".join(graph),
          "-map", "[vout]", "-map", "1:a", "-t", f"{dur:.3f}",
          "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-profile:v", "high", "-pix_fmt", "yuv420p",
          "-r", str(fps), "-video_track_timescale", "15360",
          "-c:a", "aac", "-b:a", "192k", "-ar", str(audio_rate), "-ac", "2", out_path], "Making the end card")
    return dur
