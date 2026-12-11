"""The look of a reel: colour grade, transitions, text style and shot matching.

A style preset sets the look; a reel can override the grade and transition
(`settings.look`), from the reel editor or an AI instruction. Everything is
plain FFmpeg filters, so there are no LUT files to ship.

Shot matching evens out white balance and exposure between shots (different
phones, mixed lighting) before the grade, so the grade lands the same way on
every shot. It corrects part of the way towards the reel's median, never all
the way, and within tight limits, so a deliberately dark or warm shot keeps
its character.
"""

from __future__ import annotations

import math
import subprocess
from dataclasses import dataclass

import numpy as np

GRADES: dict[str, list[str]] = {
    "natural": [],
    "warm": ["colorbalance=rs=0.04:bs=-0.04:rm=0.05:bm=-0.05:rh=0.03:bh=-0.03", "eq=saturation=1.08"],
    "cool": ["colorbalance=rs=-0.03:bs=0.04:rm=-0.04:bm=0.05:rh=-0.02:bh=0.02"],
    # Teal shadows, warm highlights, a touch more contrast, gentle vignette.
    "cinematic": ["colorbalance=rs=-0.06:gs=0.01:bs=0.07:rh=0.07:gh=0.01:bh=-0.06",
                  "eq=contrast=1.06:brightness=0.015:saturation=0.9", "vignette=angle=PI/7"],
    "punchy": ["eq=contrast=1.12:saturation=1.25:gamma=0.98"],
    "soft": ["eq=contrast=0.92:brightness=0.02:saturation=0.88"],
    "mono": ["hue=s=0", "eq=contrast=1.1"],
}
TRANSITIONS = ("cut", "crossfade", "dip")
TEXT_STYLES = ("bold_box", "clean", "outline")

# Shot matching limits.
MATCH_STRENGTH = 0.6        # how far towards the reel's median to move
MAX_GAIN = 0.12             # per-channel white balance change, ±12 %
GAMMA_RANGE = (0.8, 1.25)


@dataclass(frozen=True)
class Look:
    grade: str = "natural"
    transition: str = "cut"
    transition_s: float = 0.3
    text_style: str = "bold_box"
    match_shots: bool = True

    def as_dict(self) -> dict:
        return {"grade": self.grade, "transition": self.transition, "transition_s": self.transition_s,
                "text_style": self.text_style, "match_shots": self.match_shots}


def resolve_look(preset: dict | None, override: dict | None = None) -> Look:
    """Preset look, then the reel's own overrides. Unknown values are ignored."""
    p = preset or {}
    o = override or {}

    def pick(key: str, allowed, default):
        for src in (o, p):
            v = src.get(key)
            if v in allowed:
                return v
        return default

    try:
        t = float(o.get("transition_s") or p.get("transition_s") or 0.3)
    except (TypeError, ValueError):
        t = 0.3
    match = o.get("match_shots", p.get("match_shots", True))
    return Look(
        grade=pick("grade", GRADES, "natural"),
        transition=pick("transition", TRANSITIONS, "cut"),
        transition_s=min(1.0, max(0.1, t)),
        text_style=pick("text_style", TEXT_STYLES, "bold_box"),
        match_shots=bool(match) if match is not None else True,
    )


def grade_filters(grade: str) -> list[str]:
    return list(GRADES.get(grade, []))


# ── Shot matching ──────────────────────────────────────────────────────────


@dataclass(frozen=True)
class ShotStats:
    r: float
    g: float
    b: float
    luma: float  # 0..1


def stats_from_pixels(px: np.ndarray) -> ShotStats | None:
    """Mean colour of the mid-tones (clipped shadows/highlights say nothing
    about white balance). `px` is (..., 3) uint8 RGB."""
    flat = px.reshape(-1, 3).astype(np.float64)
    if flat.size == 0:
        return None
    luma = flat @ np.array([0.2126, 0.7152, 0.0722])
    mid = flat[(luma > 16) & (luma < 240)]
    if len(mid) < max(50, len(flat) // 20):
        mid = flat
    r, g, b = (float(x) + 1.0 for x in mid.mean(axis=0))
    return ShotStats(r=r, g=g, b=b, luma=float(np.clip(luma.mean() / 255.0, 0.02, 0.98)))


def measure(path: str, duration: float, frames: int = 5) -> ShotStats | None:
    """Sample a few small frames across the clip."""
    rate = max(frames / max(duration, 0.1), 0.2)
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-vf", f"fps={rate:.3f},scale=64:36,format=rgb24",
         "-frames:v", str(frames), "-f", "rawvideo", "-"],
        capture_output=True, check=False,
    )
    if proc.returncode != 0 or not proc.stdout:
        return None
    px = np.frombuffer(proc.stdout, dtype=np.uint8)
    px = px[: len(px) - len(px) % 3].reshape(-1, 3)
    return stats_from_pixels(px)


def match_filters(stats: list[ShotStats | None], skip_exposure: list[bool] | None = None) -> list[list[str]]:
    """One filter list per shot that nudges it towards the reel's median
    white balance and exposure."""
    known = [s for s in stats if s]
    if len(known) < 2:
        return [[] for _ in stats]
    target_rg = float(np.median([s.r / s.g for s in known]))
    target_bg = float(np.median([s.b / s.g for s in known]))
    target_l = float(np.median([s.luma for s in known]))
    out: list[list[str]] = []
    for i, s in enumerate(stats):
        if not s:
            out.append([])
            continue
        f: list[str] = []
        rg, bg = s.r / s.g, s.b / s.g
        gr = 1 + MATCH_STRENGTH * (target_rg / rg - 1)
        gb = 1 + MATCH_STRENGTH * (target_bg / bg - 1)
        gr = min(1 + MAX_GAIN, max(1 - MAX_GAIN, gr))
        gb = min(1 + MAX_GAIN, max(1 - MAX_GAIN, gb))
        if abs(gr - 1) > 0.01 or abs(gb - 1) > 0.01:
            f.append(f"colorchannelmixer=rr={gr:.3f}:gg=1:bb={gb:.3f}")
        if not (skip_exposure and skip_exposure[i]):
            want = s.luma + MATCH_STRENGTH * (target_l - s.luma)
            # out = in^(1/gamma); solve mean^(1/gamma) = want.
            gamma = math.log(s.luma) / math.log(min(0.98, max(0.02, want)))
            gamma = min(GAMMA_RANGE[1], max(GAMMA_RANGE[0], gamma))
            if abs(gamma - 1) > 0.02:
                f.append(f"eq=gamma={gamma:.3f}")
        out.append(f)
    return out
