"""Captions: transcribe speech with word timings, map the words onto a reel's
timeline, group them into short lines, and write them as styled ASS
(burned in by libass) and SRT (for platforms' own captions).

Transcription runs locally with faster-whisper (no extra API key). The
model is `VIDEO_WHISPER_MODEL` (default "small"); the Modal image downloads
it at build time. Only words from shots that keep their own sound are used,
so music-only reels get no captions.
"""

from __future__ import annotations

import os
import re
import subprocess
from dataclasses import dataclass

import numpy as np

from .brand import ass_colour, text_on
from .media import MediaError

MODEL_NAME = os.environ.get("VIDEO_WHISPER_MODEL", "small")
STYLES = ("bold", "karaoke", "boxed", "minimal")
SR = 16000

_model = None


@dataclass(frozen=True)
class Word:
    w: str
    s: float
    e: float


@dataclass(frozen=True)
class Line:
    start: float
    end: float
    words: tuple[Word, ...]
    asset_id: str | None = None
    src_start: float = 0.0     # where these words sit in the source file
    src_end: float = 0.0

    @property
    def text(self) -> str:
        return " ".join(w.w for w in self.words)


# ── Transcription ──────────────────────────────────────────────────────────


def _load_model():
    global _model
    if _model is None:
        try:
            from faster_whisper import WhisperModel
        except ImportError as err:  # pragma: no cover — installed in the Modal image
            from .pipeline import ConfigError  # late: pipeline imports the renderer

            raise ConfigError("Captions need faster-whisper in the worker image.") from err
        _model = WhisperModel(MODEL_NAME, device="cpu", compute_type="int8")
    return _model


def decode(src: str, max_s: float = 3600) -> np.ndarray:
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", src, "-t", str(max_s), "-vn", "-ac", "1", "-ar", str(SR),
         "-f", "f32le", "-"],
        capture_output=True, check=False,
    )
    if proc.returncode != 0:
        raise MediaError("The sound in this file couldn't be read.")
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def transcribe(src: str) -> dict:
    """{model, language, words: [{w, s, e, p}]} for a file's speech."""
    audio = decode(src)
    if len(audio) < SR // 2:
        return {"model": MODEL_NAME, "language": None, "words": []}
    segs, info = _load_model().transcribe(audio, word_timestamps=True, vad_filter=True, beam_size=5)
    words = []
    for seg in segs:
        for w in seg.words or []:
            text = w.word.strip()
            if text:
                words.append({"w": text, "s": round(float(w.start), 3), "e": round(float(w.end), 3),
                              "p": round(float(w.probability), 2)})
    return {"model": MODEL_NAME, "language": info.language, "words": words}


# ── Timeline ───────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Span:
    """One shot as the captions see it."""
    asset_id: str
    src_start: float
    src_end: float
    reel_start: float
    with_sound: bool


def reel_words(spans: list[Span], transcripts: dict[str, dict]) -> list[tuple[Word, Span]]:
    """Words spoken inside each shot that keeps its sound, on the reel's clock.
    A word counts when most of it falls inside the shot."""
    out = []
    for sp in spans:
        if not sp.with_sound:
            continue
        for w in (transcripts.get(sp.asset_id) or {}).get("words") or []:
            s, e = float(w["s"]), float(w["e"])
            mid = (s + e) / 2
            if sp.src_start <= mid <= sp.src_end:
                rs = sp.reel_start + max(0.0, s - sp.src_start)
                re_ = sp.reel_start + min(sp.src_end, e) - sp.src_start
                out.append((Word(str(w["w"]), round(rs, 3), round(max(rs + 0.05, re_), 3)), sp))
    return out


_BREAK_AFTER = re.compile(r"[.!?,;:]$")


def group_lines(words: list[tuple[Word, Span]], max_chars: int = 18, max_words: int = 4,
                max_gap: float = 0.6, max_dur: float = 2.5) -> list[Line]:
    """Short, punchy chunks for vertical video: a new line at punctuation,
    pauses, a new shot, or when the line gets too long."""
    lines: list[Line] = []
    limits: list[float] = []   # the end of the shot each line was spoken in
    cur: list[tuple[Word, Span]] = []

    def flush():
        if cur:
            ws = tuple(w for w, _ in cur)
            sp = cur[0][1]
            off = sp.src_start - sp.reel_start
            lines.append(Line(ws[0].s, ws[-1].e, ws, sp.asset_id, round(ws[0].s + off, 3), round(ws[-1].e + off, 3)))
            limits.append(sp.reel_start + (sp.src_end - sp.src_start))
            cur.clear()

    for w, sp in words:
        if cur:
            prev, psp = cur[-1]
            text_len = len(" ".join(x.w for x, _ in cur)) + 1 + len(w.w)
            if (sp is not psp or w.s - prev.e > max_gap or text_len > max_chars or len(cur) >= max_words
                    or w.e - cur[0][0].s > max_dur or _BREAK_AFTER.search(prev.w)):
                flush()
        cur.append((w, sp))
    flush()
    # Hold each line until the next one (no flicker), but at most 0.6 s and
    # never past the end of its shot.
    held = []
    for i, ln in enumerate(lines):
        nxt = lines[i + 1].start if i + 1 < len(lines) else ln.end + 0.6
        end = max(ln.end, min(nxt, ln.end + 0.6, limits[i])) if nxt > ln.start else ln.end
        held.append(Line(ln.start, round(end, 3), ln.words, ln.asset_id, ln.src_start, ln.src_end))
    return held


# ── Output ─────────────────────────────────────────────────────────────────


def _ts_ass(t: float) -> str:
    t = max(0.0, t)
    h, rem = divmod(t, 3600)
    m, s = divmod(rem, 60)
    return f"{int(h)}:{int(m):02d}:{s:05.2f}"


def _ts_srt(t: float) -> str:
    ms = round(max(0.0, t) * 1000)
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _esc(text: str) -> str:
    return text.replace("\\", "").replace("{", "(").replace("}", ")").replace("\n", " ")


def to_ass(lines: list[Line], style: str, width: int, height: int, font: str = "DejaVu Sans",
           bold: bool = True, primary: str | None = None, accent: str | None = None,
           custom: dict | None = None) -> str:
    """ASS subtitles. `primary` (#RRGGBB) colours the box of "boxed"
    captions, `accent` the highlighted word of "karaoke"; defaults are a
    dark box and yellow."""
    portrait = width < height
    size = int(width * (0.075 if portrait else 0.05))
    margin_v = int(height * 0.30)      # above the platform's caption/UI area and the closing text
    upper = style in ("bold", "karaoke")
    # ASS colours are &HAABBGGRR.
    fore, hi = "&H00FFFFFF", ass_colour(accent) if accent else "&H0000E5FF"
    edge = "&H00000000"   # outline colour; with BorderStyle 3 it paints the box
    if style == "boxed":
        border_style, outline, shadow, back = 3, max(6, size // 5), 0, "&H40000000"
        if primary:
            edge = ass_colour(primary, 0.1)
            fore = ass_colour(text_on(primary))
    elif style == "minimal":
        size = int(size * 0.8)
        border_style, outline, shadow, back = 1, max(1, size // 22), max(1, size // 18), "&H80000000"
    else:
        border_style, outline, shadow, back = 1, max(3, size // 11), max(1, size // 25), "&H80000000"
    # The reel's own caption text style (font/weight come in as `font`/`bold`).
    custom = custom or {}
    spacing, align = 0, 2
    if custom.get("size"):
        size = int(size * float(custom["size"]))
    if custom.get("letter_spacing"):
        spacing = round(float(custom["letter_spacing"]) * size, 1)
    if custom.get("colour"):
        fore = ass_colour(custom["colour"])
    if custom.get("case"):
        upper = custom["case"] == "upper"
    if custom.get("position") == "middle":
        align, margin_v = 5, 0
    elif custom.get("position") == "top":
        align, margin_v = 8, int(height * 0.12)
    head = (
        "[Script Info]\nScriptType: v4.00+\nWrapStyle: 0\nScaledBorderAndShadow: yes\n"
        f"PlayResX: {width}\nPlayResY: {height}\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, "
        "Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, "
        "MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Cap,{font},{size},{fore},{hi},{edge},{back},"
        f"{-1 if bold else 0},0,0,0,100,100,{spacing},0,{border_style},{outline},{shadow},{align},"
        f"{int(width * 0.08)},{int(width * 0.08)},{margin_v},1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    events = []
    for ln in lines:
        words = [_esc(w.w.upper() if upper else w.w) for w in ln.words]
        if style == "karaoke":
            # One event per word: the word being said is highlighted (accent colour).
            for i, w in enumerate(ln.words):
                start = w.s if i else ln.start
                end = ln.words[i + 1].s if i + 1 < len(ln.words) else ln.end
                if end <= start:
                    continue
                text = " ".join(f"{{\\c{hi}&}}{x}{{\\c{fore}&}}" if j == i else x
                                for j, x in enumerate(words))
                events.append(f"Dialogue: 0,{_ts_ass(start)},{_ts_ass(end)},Cap,,0,0,0,,{text}")
        else:
            events.append(f"Dialogue: 0,{_ts_ass(ln.start)},{_ts_ass(ln.end)},Cap,,0,0,0,,{' '.join(words)}")
    return head + "\n".join(events) + "\n"


def to_srt(lines: list[Line]) -> str:
    return "\n".join(f"{i}\n{_ts_srt(ln.start)} --> {_ts_srt(ln.end)}\n{ln.text}\n"
                     for i, ln in enumerate(lines, 1))


# ── Corrections ────────────────────────────────────────────────────────────


def apply_correction(transcript: dict, src_start: float, src_end: float, text: str) -> dict:
    """Replace the words between src_start and src_end with `text`, spread
    evenly over the same time, so a corrected line keeps its timing. An
    empty text removes the line. Pure."""
    words = list((transcript or {}).get("words") or [])
    inside = [w for w in words if src_start - 1e-3 <= (float(w["s"]) + float(w["e"])) / 2 <= src_end + 1e-3]
    if not inside:
        return dict(transcript or {})
    s0, e0 = float(inside[0]["s"]), float(inside[-1]["e"])
    keep = [w for w in words if w not in inside]
    new = text.split()
    step = (e0 - s0) / max(1, len(new))
    added = [{"w": t, "s": round(s0 + i * step, 3), "e": round(s0 + (i + 1) * step, 3), "p": 1.0}
             for i, t in enumerate(new)]
    out = dict(transcript)
    out["words"] = sorted(keep + added, key=lambda w: float(w["s"]))
    return out
