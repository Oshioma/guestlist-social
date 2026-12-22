"""Render a reel from its edit decision list (non-destructive: sources are
only read).

Per shot:
  1. cut the moment out of the source (original when we still have it,
     otherwise the 720p preview), HDR tone-mapped, upright
  2. optional fixes: stabilise (vid.stab 2-pass, falls back to deshake),
     brighten, sharpen
  3. reframe to the reel's aspect around the subject (faces when a face
     model is available, otherwise saliency + motion), with a slow pan when
     the subject moves; never a blind centre crop
  4. scale to 1080p, 30 fps, the style's colour grade (after evening out
     colour/exposure between shots), optional on-screen text, short audio
     fades so cuts don't click
Then all shots are joined (straight cuts: stream copy; crossfade or dip to
black: one re-encode with xfade), the client's end card is added, and a
final pass adds the logo watermark, burns in captions, mixes music and
levels the sound for social (-14 LUFS).
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import tempfile
import textwrap
from collections.abc import Callable
from dataclasses import dataclass, field, replace

import numpy as np

from . import background as backgrounds
from . import brand as brands
from . import captions as caps
from . import look as looks
from . import orient
from . import textstyle as textstyles
from .brand import Brand
from .look import Look
from .media import MediaError, _ffmpeg_has_filter, _tonemap_chain
from .music import MusicBed, mix_graph

log = logging.getLogger("gl_video")

SIZES = {"9:16": (1080, 1920), "1:1": (1080, 1080), "16:9": (1920, 1080)}
FPS = 30
AUDIO_RATE = 48000
FADE_S = 0.04
FONT_CANDIDATES = [
    os.environ.get("VIDEO_FONT", ""),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
]
FACE_MODEL = os.environ.get("VIDEO_FACE_MODEL", "/opt/models/face_yunet.onnx")


@dataclass
class Shot:
    src: str                 # path or signed URL
    start_s: float
    end_s: float
    src_w: int               # display size (after rotation)
    src_h: int
    is_hdr: bool = False
    has_audio: bool = True
    crop: dict = field(default_factory=dict)      # {"cx0","cy0","cx1","cy1"} in 0..1
    enhance: dict = field(default_factory=dict)   # stabilise / brighten / sharpen
    audio: dict = field(default_factory=dict)     # keep, gain
    text: str | None = None
    text_pos: str = "top"    # top | bottom
    text_style: dict = field(default_factory=dict)  # reel + shot text style (textstyle.clean)
    tail_s: float = 0.0      # footage available after end_s (lets a crossfade keep the cut point)
    asset_id: str = ""       # which footage file (for captions)
    rotation: int = 0        # turn the picture this far clockwise first (sideways camera)
    background: dict = field(default_factory=dict)  # background.clean(): blur / colour / image
    matte: str = ""          # cut-out video (path or URL) when background is set
    bg_image: str = ""       # picture for an "image" background (path or URL)

    @property
    def duration(self) -> float:
        return max(0.1, self.end_s - self.start_s)


# ── Subject tracking (for reframing) ──────────────────────────────────────


def _saliency(gray: np.ndarray) -> np.ndarray:
    """Spectral-residual saliency (Hou & Zhang 2007) in numpy."""
    import cv2

    small = cv2.resize(gray, (64, 64)).astype(np.float32)
    f = np.fft.fft2(small)
    log_amp = np.log(np.abs(f) + 1e-6)
    residual = log_amp - cv2.blur(log_amp, (3, 3))
    sal = np.abs(np.fft.ifft2(np.exp(residual + 1j * np.angle(f)))) ** 2
    sal = cv2.GaussianBlur(sal.astype(np.float32), (9, 9), 2.5)
    return cv2.resize(sal, (gray.shape[1], gray.shape[0]))


def _faces(bgr: np.ndarray) -> list[tuple[float, float, float]]:
    """(cx, cy, size) of faces, normalised. Empty without the model."""
    import cv2

    if not os.path.exists(FACE_MODEL) or not hasattr(cv2, "FaceDetectorYN"):
        return []
    h, w = bgr.shape[:2]
    try:
        det = cv2.FaceDetectorYN.create(FACE_MODEL, "", (w, h), 0.7)
        _, faces = det.detect(bgr)
    except cv2.error:
        return []
    out = []
    for f in faces if faces is not None else []:
        x, y, fw, fh = f[:4]
        out.append(((x + fw / 2) / w, (y + fh / 2) / h, max(fw / w, fh / h)))
    return out


def _sample_frames(src: str, start: float, dur: float, n: int = 6, width: int = 320,
                   rotation: int = 0) -> list[np.ndarray]:
    """n evenly spaced frames (BGR) from [start, start+dur)."""
    frames = []
    for i in range(n):
        t = start + dur * (i + 0.5) / n
        proc = subprocess.run(
            ["ffmpeg", "-nostdin", "-v", "error", "-ss", f"{t:.3f}", "-i", src, "-frames:v", "1",
             "-vf", f"scale={width}:-2", "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"],
            capture_output=True, check=False, timeout=120,
        )
        data = proc.stdout
        if proc.returncode != 0 or not data:
            continue
        h = len(data) // (width * 3)
        if h <= 0:
            continue
        frame = np.frombuffer(data[: width * h * 3], np.uint8).reshape(h, width, 3)
        frames.append(orient.rotate_frame(frame, rotation))
    return frames


def _focus_point(frame: np.ndarray, prev: np.ndarray | None) -> tuple[float, float]:
    import cv2

    faces = _faces(frame)
    if faces:
        # Biggest face wins; aim a little above centre so eyes sit high.
        cx, cy, _ = max(faces, key=lambda f: f[2])
        return cx, cy
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    weight = _saliency(gray)
    if prev is not None and prev.shape == frame.shape:
        motion = cv2.absdiff(gray, cv2.cvtColor(prev, cv2.COLOR_BGR2GRAY)).astype(np.float32)
        motion = cv2.GaussianBlur(motion, (21, 21), 6)
        if motion.max() > 8:
            weight = weight / (weight.max() + 1e-6) + 0.7 * motion / (motion.max() + 1e-6)
    weight = weight - np.percentile(weight, 70)
    weight[weight < 0] = 0
    total = float(weight.sum())
    if total <= 1e-6:
        return 0.5, 0.5
    ys, xs = np.mgrid[0:weight.shape[0], 0:weight.shape[1]]
    return float((weight * xs).sum() / total / weight.shape[1]), float((weight * ys).sum() / total / weight.shape[0])


def track_subject(src: str, start: float, dur: float, rotation: int = 0) -> dict:
    """Where to frame this shot: start and end focus points (0..1). Pure
    analysis; the result is stored on the edit decision so a person can
    adjust it later."""
    rot = orient.normalise(rotation)
    frames = _sample_frames(src, start, dur, rotation=rot)
    if not frames:
        return {"cx0": 0.5, "cy0": 0.5, "cx1": 0.5, "cy1": 0.5, "auto": True, "rot": rot}
    pts = []
    prev = None
    for f in frames:
        pts.append(_focus_point(f, prev))
        prev = f
    pts_a = np.array(pts)
    half = max(1, len(pts) // 2)
    a = np.median(pts_a[:half], axis=0)
    b = np.median(pts_a[half:] if len(pts) > 1 else pts_a, axis=0)
    # Only pan when the subject really moves; otherwise hold steady.
    if np.hypot(*(b - a)) < 0.08:
        a = b = np.median(pts_a, axis=0)
    # Pull gently towards the centre: saliency is noisy, framing shouldn't be.
    a = 0.5 + (a - 0.5) * 0.85
    b = 0.5 + (b - 0.5) * 0.85
    return {"cx0": round(float(a[0]), 3), "cy0": round(float(a[1]), 3),
            "cx1": round(float(b[0]), 3), "cy1": round(float(b[1]), 3), "auto": True, "rot": rot}


# ── Filters ────────────────────────────────────────────────────────────────


def _even(v: float) -> int:
    return max(2, int(v) // 2 * 2)


def crop_filter(src_w: int, src_h: int, out_w: int, out_h: int, crop: dict, dur: float) -> str:
    """Crop to the output aspect around the focus point (linear pan from
    start to end point), then scale. Pure."""
    target = out_w / out_h
    src_ar = src_w / src_h
    cx0, cy0 = float(crop.get("cx0", 0.5)), float(crop.get("cy0", 0.5))
    cx1, cy1 = float(crop.get("cx1", cx0)), float(crop.get("cy1", cy0))
    zoom = max(1.0, min(2.0, float(crop.get("zoom", 1.0))))
    if src_ar > target:          # too wide → crop width
        ch = src_h / zoom
        cw = ch * target
    else:                        # too tall → crop height
        cw = src_w / zoom
        ch = cw / target
    cw, ch = _even(min(cw, src_w)), _even(min(ch, src_h))
    max_x, max_y = src_w - cw, src_h - ch

    def axis(c0: float, c1: float, size: int, span: int, max_off: int) -> str:
        p0 = min(max_off, max(0, c0 * size - span / 2))
        p1 = min(max_off, max(0, c1 * size - span / 2))
        if abs(p1 - p0) < 2:
            return str(int(p0))
        # Smooth ease-in-out pan across the shot.
        return f"'{p0:.1f}+({p1 - p0:.1f})*(1-cos(PI*min(t/{dur:.3f},1)))/2'"

    x = axis(cx0, cx1, src_w, cw, max_x)
    y = axis(cy0, cy1, src_h, ch, max_y)
    return f"crop={cw}:{ch}:{x}:{y},scale={out_w}:{out_h}:flags=lanczos,setsar=1"


def enhance_filters(enhance: dict, stab_trf: str | None) -> list[str]:
    out = []
    if enhance.get("stabilise"):
        if stab_trf:
            out.append(f"vidstabtransform=input={stab_trf}:smoothing=12:optzoom=1:zoomspeed=0.2:interpol=bicubic")
        else:
            out.append("deshake=rx=32:ry=32")
    if enhance.get("brighten"):
        out.append("eq=gamma=1.3:brightness=0.03:saturation=1.06")
    if enhance.get("sharpen"):
        out.append("unsharp=5:5:0.9:5:5:0.0")
    return out


def _font() -> str | None:
    return next((f for f in FONT_CANDIDATES if f and os.path.exists(f)), None)


def text_filter(text: str, out_w: int, out_h: int, pos: str, workdir: str, name: str,
                style: str = "bold_box", brand: Brand | None = None) -> str | None:
    font = brands.font_file(brand.font) if brand else _font()
    if not text.strip() or not font or not _ffmpeg_has_filter("drawtext"):
        return None
    chars = 16 if out_w < out_h else 26
    path = os.path.join(workdir, f"{name}.txt")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(textwrap.wrap(text.strip(), chars)[:3]))
    size = int(out_w * (0.068 if out_w < out_h else 0.045))
    y = "h*0.16" if pos == "top" else "h*0.70"
    if style == "clean":
        deco = f":shadowcolor=black@0.55:shadowx={max(2, size // 18)}:shadowy={max(2, size // 14)}"
    elif style == "outline":
        deco = f":borderw={max(2, size // 14)}:bordercolor=black@0.85"
    else:
        box = brands.ff_colour(brand.primary, 0.88) if brand and brand.primary else "black@0.45"
        deco = f":box=1:boxcolor={box}:boxborderw={size // 2}"
    colour = "white"
    if style == "bold_box" and brand and brand.primary:
        colour = brands.ff_colour(brands.text_on(brand.primary))
    return (f"drawtext=fontfile={font}:textfile={path}:expansion=none:fontsize={size}:fontcolor={colour}"
            f":line_spacing={size // 4}{deco}:x=(w-text_w)/2:y={y}:fix_bounds=1")


def styled_text_filter(shot: Shot, out_w: int, out_h: int, workdir: str, idx: int,
                       look: Look, brand: Brand | None = None) -> str | None:
    """The shot's text drawn as a PNG in its full style (font weight, letter
    spacing, line height…) and laid over the picture. None if it can't be
    drawn here (then plain drawtext is used)."""
    if not _ffmpeg_has_filter("movie") or not _ffmpeg_has_filter("overlay"):
        return None
    style = textstyles.resolve(look.text_style, brand, reel=shot.text_style)
    png = os.path.join(workdir, f"text{idx}.png")
    try:
        if not textstyles.render_png(shot.text or "", style, out_w, out_h, shot.text_pos, png):
            return None
    except Exception as err:  # noqa: BLE001 — fall back to plain text rather than fail the reel
        log.warning("styled text failed, using plain text: %s", err)
        return None
    return (f"null[gltxtbase{idx}];movie=filename={png},format=rgba[gltxt{idx}];"
            f"[gltxtbase{idx}][gltxt{idx}]overlay=0:0:format=auto")


def _run(cmd: list[str], what: str) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"{what} failed: {proc.stderr[-600:]}")


# ── Render ─────────────────────────────────────────────────────────────────


def _cut(shot: Shot, workdir: str, idx: int) -> str:
    """Cut (fast seek) + tone-map into a near-lossless intermediate."""
    raw = os.path.join(workdir, f"raw{idx}.mp4")
    turn = orient.ffmpeg_filter(shot.rotation)
    vf = (_tonemap_chain() if shot.is_hdr else "") + (f"{turn}," if turn else "") + "format=yuv420p"
    _run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-ss", f"{shot.start_s:.3f}", "-i", shot.src,
          "-t", f"{shot.duration:.3f}", "-map", "0:v:0", "-map", "0:a:0?", "-vf", vf,
          "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-c:a", "pcm_s16le",
          "-ar", str(AUDIO_RATE), "-ac", "2", raw], "Cutting the shot")
    return raw


def _swap_background(shot: Shot, raw: str, workdir: str, idx: int) -> str:
    """The upright cut with the subject laid over the shot's new background."""
    if not (shot.background and shot.matte):
        return raw
    out = os.path.join(workdir, f"bgraw{idx}.mp4")
    backgrounds.apply(raw, shot.background, shot.matte, shot.src_w, shot.src_h, shot.duration, out,
                      shot.bg_image or None, lead=backgrounds.matte_lead(shot.start_s))
    os.remove(raw)
    return out


def _finish(shot: Shot, raw: str, aspect: str, out_path: str, workdir: str, idx: int,
            look: Look, match: list[str], brand: Brand | None = None) -> None:
    out_w, out_h = SIZES[aspect]
    dur = shot.duration

    # Stabilisation analysis pass.
    trf = None
    if shot.enhance.get("stabilise") and _ffmpeg_has_filter("vidstabdetect"):
        trf = os.path.join(workdir, f"stab{idx}.trf")
        _run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", raw, "-vf",
              f"vidstabdetect=shakiness=6:accuracy=12:result={trf}", "-f", "null", "-"], "Stabilising")

    # Match → fixes → reframe → size/fps → grade → text.
    # colorchannelmixer works in RGB; vid.stab and x264 need planar YUV back.
    chain = [*match, "format=yuv420p"] if match else []
    chain += enhance_filters(shot.enhance, trf)
    chain.append(crop_filter(shot.src_w, shot.src_h, out_w, out_h, shot.crop, dur))
    chain.append(f"fps={FPS}")
    chain.extend(looks.grade_filters(look.grade))
    if shot.text:
        tf = styled_text_filter(shot, out_w, out_h, workdir, idx, look, brand)
        if tf is None:
            tf = text_filter(shot.text, out_w, out_h, shot.text_pos, workdir, f"text{idx}", look.text_style, brand)
        if tf:
            chain.append(tf)
    chain.append("format=yuv420p")

    keep = shot.has_audio and shot.audio.get("keep", True) and _has_audio_stream(raw)
    gain = float(shot.audio.get("gain", 1.0)) if keep else 0.0
    fade_out = max(0.0, dur - FADE_S)
    if keep:
        audio_in = ["-map", "0:a:0"]
        af = f"volume={gain:.3f},afade=t=in:d={FADE_S},afade=t=out:st={fade_out:.3f}:d={FADE_S}"
        extra_in: list[str] = []
    else:
        extra_in = ["-f", "lavfi", "-t", f"{dur:.3f}", "-i", f"anullsrc=r={AUDIO_RATE}:cl=stereo"]
        audio_in = ["-map", "1:a:0"]
        af = "anull"
    _run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-i", raw, *extra_in, "-map", "0:v:0", *audio_in,
          "-vf", ",".join(chain), "-af", af, "-t", f"{dur:.3f}",
          "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-profile:v", "high", "-pix_fmt", "yuv420p",
          "-r", str(FPS), "-video_track_timescale", "15360",
          "-c:a", "aac", "-b:a", "192k", "-ar", str(AUDIO_RATE), "-ac", "2", out_path], "Rendering the shot")
    os.remove(raw)


def render_shot(shot: Shot, aspect: str, out_path: str, workdir: str, idx: int,
                look: Look | None = None, match: list[str] | None = None) -> None:
    raw = _swap_background(shot, _cut(shot, workdir, idx), workdir, idx)
    _finish(shot, raw, aspect, out_path, workdir, idx, look or Look(), match or [])


def _has_audio_stream(path: str) -> bool:
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                          "-of", "csv=p=0", path], capture_output=True, text=True, check=False).stdout
    return bool(out.strip())


def _with_handles(shots: list[Shot], look: Look, card_after: bool = False) -> tuple[list[Shot], float]:
    """For crossfades/dips each join overlaps two shots. Borrow that overlap
    from footage just after each cut (when the file has it) so the reel keeps
    its length and every shot still reaches its chosen end point. With an end
    card the last shot also joins onto something, so it gets a handle too."""
    if look.transition == "cut" or len(shots) + int(card_after) < 2:
        return shots, 0.0
    t = min(look.transition_s, 0.45 * min(s.duration for s in shots))
    out = []
    for i, s in enumerate(shots):
        ext = min(t, max(0.0, s.tail_s)) if i < len(shots) - 1 or card_after else 0.0
        out.append(replace(s, end_s=s.end_s + ext) if ext > 0 else s)
    return out, t


def _join(parts: list[str], durations: list[float], look: Look, t: float, out_path: str, workdir: str) -> None:
    if look.transition == "cut" or len(parts) < 2 or t <= 0 or not _ffmpeg_has_filter("xfade"):
        listing = os.path.join(workdir, "list.txt")
        with open(listing, "w") as fh:
            fh.writelines(f"file '{p}'\n" for p in parts)
        _run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", listing,
              "-c", "copy", out_path], "Joining shots")
        return
    kind = "fadeblack" if look.transition == "dip" else "fade"
    inputs: list[str] = []
    for p in parts:
        inputs += ["-i", p]
    graph, v, a, offset = [], "[0:v]", "[0:a]", 0.0
    for i in range(1, len(parts)):
        offset += durations[i - 1] - t
        vo, ao = f"[v{i}]", f"[a{i}]"
        graph.append(f"{v}[{i}:v]xfade=transition={kind}:duration={t:.3f}:offset={offset:.3f}{vo}")
        graph.append(f"{a}[{i}:a]acrossfade=d={t:.3f}:c1=tri:c2=tri{ao}")
        v, a = vo, ao
    _run(["ffmpeg", "-nostdin", "-y", "-v", "error", *inputs, "-filter_complex", ";".join(graph),
          "-map", v, "-map", a, "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-profile:v", "high",
          "-pix_fmt", "yuv420p", "-r", str(FPS), "-c:a", "aac", "-b:a", "192k", "-ar", str(AUDIO_RATE),
          "-ac", "2", out_path], "Joining shots")


@dataclass
class CaptionJob:
    """Captions to burn in. `lines` is filled in by render_reel."""
    transcripts: dict[str, dict]
    style: str = "bold"
    text: dict = field(default_factory=dict)   # the reel's own caption text style (settings.caption_text)
    lines: list = field(default_factory=list)


def _keeps_sound(s: Shot) -> bool:
    return bool(s.has_audio and s.audio.get("keep", True) and float(s.audio.get("gain", 1.0)) > 0.05)


def render_reel(shots: list[Shot], aspect: str, out_path: str,
                on_progress: Callable[[float, str], None] | None = None,
                look: Look | None = None, music: MusicBed | None = None,
                captions: CaptionJob | None = None, brand: Brand | None = None) -> float:
    """Render all shots and join them, optionally over music, with captions
    and the client's branding. Returns the duration in seconds."""
    if not shots:
        raise MediaError("This reel has no shots. Add some to the plan first.")
    if aspect not in SIZES:
        raise MediaError(f"Unknown format {aspect}.")
    look = look or Look()
    card = bool(brand and brand.has_end_card)
    shots, t = _with_handles(shots, look, card_after=card)
    steps = 2 * len(shots) + 1
    workdir = tempfile.mkdtemp(prefix="reel-")
    try:
        raws = []
        for i, s in enumerate(shots):
            if on_progress:
                on_progress(i / steps, f"Cutting shot {i + 1} of {len(shots)}")
            raws.append(_swap_background(s, _cut(s, workdir, i), workdir, i))

        if look.match_shots and len(shots) > 1:
            if on_progress:
                on_progress(len(shots) / steps, "Matching colour between shots")
            stats = [looks.measure(r, s.duration) for r, s in zip(raws, shots, strict=True)]
            matches = looks.match_filters(stats, [bool(s.enhance.get("brighten")) for s in shots])
        else:
            matches = [[] for _ in shots]

        parts, durations = [], []
        for i, s in enumerate(shots):
            if on_progress:
                on_progress((len(shots) + i) / steps, f"Making shot {i + 1} of {len(shots)}")
            part = os.path.join(workdir, f"shot{i:03d}.mp4")
            _finish(s, raws[i], aspect, part, workdir, i, look, matches[i], brand)
            parts.append(part)
            durations.append(_duration(part) or s.duration)
        out_w, out_h = SIZES[aspect]
        card_s = 0.0
        if brand and card:
            part = os.path.join(workdir, "endcard.mp4")
            brands.end_card(brand, out_w, out_h, FPS, AUDIO_RATE, part, workdir)
            card_s = _duration(part) or brand.end_s
            parts.append(part)
            durations.append(card_s)
        if on_progress:
            on_progress((steps - 1) / steps, "Joining shots and levelling sound")
        joined = os.path.join(workdir, "joined.mp4")
        _join(parts, durations, look, t, joined, workdir)
        dur = _duration(joined)

        # Final pass: watermark → captions (video), music or levelling (audio).
        inputs = ["-i", joined]
        graph: list[str] = []
        v = "[0:v]"
        n_in = 1
        if music:
            inputs += ["-stream_loop", "-1", "-i", music.src]
            n_in += 1
            graph.append(mix_graph(music, dur))
        else:
            graph.append("[0:a]loudnorm=I=-14:TP=-1.5:LRA=11[aout]")

        if brand and brand.watermark and brand.logo:
            logo = brands.prepare_logo(brand.logo, round(out_w * brand.scale), brand.opacity,
                                       os.path.join(workdir, "logo.png"))
            inputs += ["-i", logo]
            x, y = brands.logo_xy(brand.position, out_w, out_h)
            # Not on the end card: it has the logo big in the middle.
            until = f":enable='lt(t,{dur - card_s:.3f})'" if card_s else ""
            graph.append(f"{v}[{n_in}:v]overlay=x={x}:y={y}{until}[vl]")
            n_in += 1
            v = "[vl]"

        # Captions: place each shot's words on the reel clock (crossfades
        # overlap shots by t), then burn them in.
        if captions:
            spans, start = [], 0.0
            for i, s in enumerate(shots):
                spans.append(caps.Span(s.asset_id, s.start_s, s.end_s, start, _keeps_sound(s)))
                start += durations[i] - (t if i < len(parts) - 1 else 0.0)
            captions.lines = caps.group_lines(caps.reel_words(spans, captions.transcripts),
                                              max_chars=18 if out_w < out_h else 30)
            if captions.lines:
                ass = os.path.join(workdir, "captions.ass")
                family, bold = brands.font_family(brand.font) if brand else ("DejaVu Sans", True)
                own = textstyles.clean(captions.text)
                if own.get("font") or own.get("weight"):
                    family, bold = textstyles.caption_family(
                        own.get("font") or (brand.font if brand else "classic"), own.get("weight", 700))
                with open(ass, "w", encoding="utf-8") as fh:
                    fh.write(caps.to_ass(captions.lines, captions.style, out_w, out_h, font=family, bold=bold,
                                         primary=brand.primary if brand else None,
                                         accent=brand.accent if brand else None, custom=own))
                fonts = f":fontsdir={brands.FONTS_DIR}" if os.path.isdir(brands.FONTS_DIR) else ""
                graph.append(f"{v}subtitles=filename={ass}{fonts}[vs]")
                v = "[vs]"

        if v == "[0:v]":
            video = ["-map", "0:v", "-c:v", "copy"]
        else:
            video = ["-map", v, "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-profile:v", "high",
                     "-pix_fmt", "yuv420p"]
        _run(["ffmpeg", "-nostdin", "-y", "-v", "error", *inputs, "-filter_complex", ";".join(graph),
              *video, "-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", str(AUDIO_RATE),
              "-t", f"{dur:.3f}", "-movflags", "+faststart", out_path],
             "Adding the music" if music else "Levelling sound")
        return _duration(out_path)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def _duration(path: str) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                         capture_output=True, text=True, check=False).stdout
    try:
        return round(float(out.strip()), 3)
    except ValueError:
        return 0.0


def poster(path: str, out_jpg: str, at: float = 0.6) -> None:
    _run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-ss", f"{at:.2f}", "-i", path, "-frames:v", "1",
          "-vf", "scale=540:-2", "-q:v", "3", out_jpg], "Making the cover image")
