"""Technical footage analysis with computer vision (no LLM involved).

Runs on the low-res H.264 preview (proxy): fast to decode, and every
measurement here is about relative quality, not pixel-peeping.

Steps
  1. Shot detection (PySceneDetect AdaptiveDetector) → hard cuts.
  2. One streaming pass at 10 fps / 480 px grey: per-frame sharpness
     (variance of Laplacian), exposure, and global camera motion from sparse
     optical flow (Lucas–Kanade + partial-affine RANSAC).
  3. Camera behaviour per frame, from the motion trajectory:
        speed  = smoothed motion (deliberate pans/tilts/walks)
        jitter = trajectory minus its 1 s moving average (shake)
     So a smooth pan has high speed but low jitter and is NOT penalised;
     handheld shake has high jitter; a whip/reposition between shots has very
     high speed (often with blur) and becomes its own unusable segment.
  4. Segmentation: shots are split at repositioning bursts and then into
     moments of ~2–6 s, cutting where the camera is calmest.
  5. Per-segment stats, plain-English flags, fixable issues and a technical
     score (separate from content relevance, which is scored later).
  6. Audio: loudness, silence, clipping and sound events per segment.
"""

from __future__ import annotations

import math
import subprocess
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field

import cv2
import numpy as np

FPS = 10.0
WIDTH = 480

# All motion values are a fraction of frame width (per frame at FPS).
T = {
    "pan_speed": 0.0025,        # ≥ this smoothed speed = camera intentionally moving
    "reposition_speed": 0.035,  # ≥ this = whip / repositioning between shots
    "reposition_min_s": 0.3,
    "shake_ok": 0.0025,         # jitter RMS below this = steady
    "shake_bad": 0.006,         # above = visibly shaky
    "shake_unusable": 0.016,
    "dark": 60.0,               # mean luma (0-255)
    "very_dark": 16.0,
    "overexposed_frac": 0.35,   # share of pixels ≥ 248
    "soft_rel": 0.4,            # sharpness below 40 % of this file's best …
    "soft_abs": 60.0,           # … and below this absolute Laplacian variance
    "very_blurry_abs": 2.5,
    "min_seg_s": 1.0,
    "target_seg_s": 4.0,
    "max_seg_s": 6.0,
}


@dataclass
class Segment:
    start_s: float
    end_s: float
    shot_index: int
    reposition: bool = False
    technical: dict = field(default_factory=dict)
    flags: list[str] = field(default_factory=list)
    fixable: list[str] = field(default_factory=list)
    score_technical: float = 0.0
    usable: bool = True
    unusable_reason: str | None = None
    quality_summary: str = ""

    @property
    def duration(self) -> float:
        return self.end_s - self.start_s


# ── Decoding ──────────────────────────────────────────────────────────────


def decode_frames(src: str, fps: float, width: int, gray: bool) -> Iterator[np.ndarray]:
    """Stream frames from FFmpeg at a fixed rate without holding them all."""
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height", "-of", "csv=p=0", src],
        capture_output=True, text=True, check=True,
    ).stdout.strip().split(",")
    w0, h0 = int(probe[0]), int(probe[1])
    h = int(round(h0 * width / w0 / 2) * 2)
    pix = "gray" if gray else "bgr24"
    ch = 1 if gray else 3
    proc = subprocess.Popen(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", src,
         "-vf", f"fps={fps},scale={width}:{h}:flags=area", "-pix_fmt", pix, "-f", "rawvideo", "-"],
        stdout=subprocess.PIPE,
    )
    size = width * h * ch
    assert proc.stdout is not None
    try:
        while True:
            buf = proc.stdout.read(size)
            if len(buf) < size:
                break
            arr = np.frombuffer(buf, np.uint8)
            yield arr.reshape((h, width)) if gray else arr.reshape((h, width, 3))
    finally:
        proc.stdout.close()
        proc.wait()


# ── Shot detection ────────────────────────────────────────────────────────


def detect_shots(src: str, duration_s: float) -> list[tuple[float, float]]:
    try:
        from scenedetect import AdaptiveDetector, detect

        scenes = detect(src, AdaptiveDetector(min_scene_len=8), show_progress=False)
        shots = [(s.get_seconds(), e.get_seconds()) for s, e in scenes]
    except Exception:  # noqa: BLE001 — fall back to "one shot" rather than fail
        shots = []
    if not shots:
        return [(0.0, duration_s)]
    shots[0] = (0.0, shots[0][1])
    shots[-1] = (shots[-1][0], max(shots[-1][1], duration_s))
    return shots


# ── Per-frame measurements ────────────────────────────────────────────────


_HANN: dict[tuple[int, int], np.ndarray] = {}


def _phase(a: np.ndarray, b: np.ndarray) -> tuple[float, float, float]:
    key = a.shape
    if key not in _HANN:
        _HANN[key] = cv2.createHanningWindow((key[1], key[0]), cv2.CV_32F)
    (sx, sy), r = cv2.phaseCorrelate(np.float32(a), np.float32(b), _HANN[key])
    return float(sx), float(sy), float(r)


def _global_motion(prev: np.ndarray, cur: np.ndarray) -> tuple[float, float, float, bool]:
    """Camera (not subject) motion between two frames.

    0. A confident whole-frame shift too large for tiles → fast camera move.
    1. Phase correlation on a 3x3 grid of tiles, then the median shift of the
       confident tiles. A person walking through a static shot moves a few
       tiles; the camera moving moves them all — so the median follows the
       camera and ignores subjects.
    2. If too few tiles are confident (very large shift, low texture), use
       whole-frame phase correlation.
    3. If that is weak too, sparse Lucas–Kanade + RANSAC.
    """
    h, w = prev.shape
    fx, fy, fr = _phase(prev, cur)
    # Shifts beyond ~1/4 of a tile can't be measured per tile (they alias);
    # a confident whole-frame reading that large is a fast camera move.
    if fr >= 0.3 and math.hypot(fx, fy) > w / 12:
        return fx, fy, 0.0, True
    shifts = []
    for i in range(3):
        for j in range(3):
            ys, xs = slice(i * h // 3, (i + 1) * h // 3), slice(j * w // 3, (j + 1) * w // 3)
            sx, sy, r = _phase(prev[ys, xs], cur[ys, xs])
            if r >= 0.15:
                shifts.append((sx, sy))
    if len(shifts) >= 4:
        arr = np.array(shifts)
        mx, my = float(np.median(arr[:, 0])), float(np.median(arr[:, 1]))
        agree = np.hypot(arr[:, 0] - mx, arr[:, 1] - my) <= 2.0
        # Most confident tiles must agree; during a fast whip tiles alias
        # and scatter, which is exactly when the whole-frame estimate wins.
        if agree.mean() >= 0.5:
            return mx, my, 0.0, True
    if fr >= 0.08:
        return fx, fy, 0.0, True
    return _lk_motion(prev, cur)


def _lk_motion(prev: np.ndarray, cur: np.ndarray) -> tuple[float, float, float, bool]:
    pts = cv2.goodFeaturesToTrack(prev, maxCorners=200, qualityLevel=0.01, minDistance=12, blockSize=5)
    if pts is None or len(pts) < 8:
        return 0.0, 0.0, 0.0, False
    nxt, st, _ = cv2.calcOpticalFlowPyrLK(prev, cur, pts, None, winSize=(21, 21), maxLevel=3)
    ok = st.reshape(-1) == 1
    if ok.sum() < 8:
        return 0.0, 0.0, 0.0, False
    m, _ = cv2.estimateAffinePartial2D(pts[ok], nxt[ok], method=cv2.RANSAC, ransacReprojThreshold=3.0)
    if m is None:
        return 0.0, 0.0, 0.0, False
    return float(m[0, 2]), float(m[1, 2]), float(math.atan2(m[1, 0], m[0, 0])), True


@dataclass
class FrameStats:
    t: np.ndarray
    sharp: np.ndarray
    luma: np.ndarray
    dark_frac: np.ndarray
    bright_frac: np.ndarray
    dx: np.ndarray
    dy: np.ndarray
    reliable: np.ndarray
    width: int


def measure_frames(
    src: str, shots: list[tuple[float, float]], on_progress: Callable[[float], None] | None = None,
    duration_s: float | None = None,
) -> FrameStats:
    cut_frames = {round(s * FPS) for s, _ in shots[1:]}
    sharp, luma, darkf, brightf, dx, dy, rel = [], [], [], [], [], [], []
    prev = None
    for i, g in enumerate(decode_frames(src, FPS, WIDTH, gray=True)):
        sharp.append(cv2.Laplacian(g, cv2.CV_64F).var())
        luma.append(float(g.mean()))
        darkf.append(float((g < 16).mean()))
        brightf.append(float((g >= 248).mean()))
        if prev is None or i in cut_frames:
            dx.append(0.0)
            dy.append(0.0)
            rel.append(False)
        else:
            mx, my, _, ok = _global_motion(prev, g)
            dx.append(mx / WIDTH)
            dy.append(my / WIDTH)
            rel.append(ok)
        prev = g
        if on_progress and duration_s and i % 50 == 0:
            on_progress(min(1.0, i / FPS / duration_s))
    n = len(sharp)
    return FrameStats(
        t=np.arange(n) / FPS,
        sharp=np.array(sharp), luma=np.array(luma),
        dark_frac=np.array(darkf), bright_frac=np.array(brightf),
        dx=np.array(dx), dy=np.array(dy), reliable=np.array(rel, dtype=bool),
        width=WIDTH,
    )


def _smooth(x: np.ndarray, win: int) -> np.ndarray:
    """Centred moving average. Odd window + odd-reflection padding, so a
    perfectly linear trajectory (a constant-speed pan) is reproduced exactly
    and shows zero jitter, including at the ends."""
    n = len(x)
    if n < 3:
        return x.copy()
    win = max(3, min(win, n if n % 2 else n - 1))
    if win % 2 == 0:
        win -= 1
    pad = win // 2
    xp = np.pad(x, pad, mode="reflect", reflect_type="odd")
    return np.convolve(xp, np.ones(win) / win, mode="valid")


def _raw_speed(fs: FrameStats) -> np.ndarray:
    v = np.sqrt(fs.dx**2 + fs.dy**2)
    if len(v) < 3:
        return v
    # 3-tap median: one bad motion estimate can't fake a whip.
    p = np.pad(v, 1, mode="edge")
    return np.median(np.stack([p[:-2], p[1:-1], p[2:]]), axis=0)


def reposition_mask(fs: FrameStats, shots: list[tuple[float, float]]) -> np.ndarray:
    """Frames where the camera is whipping/being repositioned between shots."""
    n = len(fs.t)
    raw = _raw_speed(fs)
    mask = np.zeros(n, dtype=bool)
    min_rep = int(T["reposition_min_s"] * FPS)
    for s, e in shots:
        a, b = round(s * FPS), min(n, round(e * FPS))
        for x, y in _runs(raw[a:b] >= T["reposition_speed"]):
            if y - x >= min_rep:
                mask[a + x: a + y] = True
    return mask


def camera_motion(fs: FrameStats, shots: list[tuple[float, float]]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per-frame (speed, jitter, reposition). Trajectories are smoothed within
    calm stretches only — never across a cut or a whip — so one whip doesn't
    smear fake shake into the steady footage either side of it."""
    n = len(fs.t)
    speed = np.zeros(n)
    jitter = np.zeros(n)
    rep = reposition_mask(fs, shots)
    raw = _raw_speed(fs)
    speed[rep] = raw[rep]
    win = int(FPS) + 1  # ~1 s, odd
    for s, e in shots:
        a, b = round(s * FPS), min(n, round(e * FPS))
        for x, y in _runs(~rep[a:b]):
            x, y = a + x, a + y
            if y - x < 2:
                continue
            # Frame x's motion was measured against the previous (cut/whip)
            # frame — drop it from this stretch's trajectory.
            dx, dy = fs.dx[x:y].copy(), fs.dy[x:y].copy()
            dx[0] = dy[0] = 0.0
            tx, ty = np.cumsum(dx), np.cumsum(dy)
            sx, sy = _smooth(tx, win), _smooth(ty, win)
            jitter[x:y] = np.sqrt((tx - sx) ** 2 + (ty - sy) ** 2)
            speed[x:y] = np.sqrt(np.gradient(sx) ** 2 + np.gradient(sy) ** 2)
    return speed, jitter, rep


# ── Segmentation ──────────────────────────────────────────────────────────


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    out, start = [], None
    for i, v in enumerate(mask):
        if v and start is None:
            start = i
        elif not v and start is not None:
            out.append((start, i))
            start = None
    if start is not None:
        out.append((start, len(mask)))
    return out


def _split_calm(a: int, b: int, speed: np.ndarray) -> list[tuple[int, int]]:
    """Split [a, b) into ~target-length pieces, cutting at the calmest frame."""
    max_n, tgt_n, min_n = (int(T[k] * FPS) for k in ("max_seg_s", "target_seg_s", "min_seg_s"))
    out = []
    while b - a > max_n:
        lo, hi = a + max(min_n, tgt_n - int(FPS)), min(b - min_n, a + tgt_n + int(FPS))
        cut = lo + int(np.argmin(speed[lo:hi])) if hi > lo else a + tgt_n
        out.append((a, cut))
        a = cut
    out.append((a, b))
    return out


def segment_frames(
    fs: FrameStats, shots: list[tuple[float, float]], speed: np.ndarray, rep_mask: np.ndarray
) -> list[tuple[int, int, int, bool]]:
    """Return (start_frame, end_frame, shot_index, is_reposition)."""
    n = len(fs.t)
    min_n = int(T["min_seg_s"] * FPS)
    out: list[tuple[int, int, int, bool]] = []
    for si, (s, e) in enumerate(shots):
        a, b = round(s * FPS), min(n, round(e * FPS))
        if b <= a:
            continue
        bursts = [(a + x, a + y) for x, y in _runs(rep_mask[a:b])]
        pieces: list[tuple[int, int, bool]] = []
        cur = a
        for x, y in bursts:
            if x > cur:
                pieces.append((cur, x, False))
            pieces.append((x, y, True))
            cur = y
        if cur < b:
            pieces.append((cur, b, False))
        # Merge too-short calm pieces into a neighbour.
        merged: list[tuple[int, int, bool]] = []
        for p in pieces:
            if not p[2] and p[1] - p[0] < min_n and merged and not merged[-1][2]:
                merged[-1] = (merged[-1][0], p[1], False)
            else:
                merged.append(p)
        for x, y, is_rep in merged:
            if is_rep or y - x < min_n:
                out.append((x, y, si, is_rep))
            else:
                out.extend((p, q, si, False) for p, q in _split_calm(x, y, speed))
    return out


# ── Scoring ───────────────────────────────────────────────────────────────


def _clamp(x: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, x))


def score_segments(
    fs: FrameStats, shots, speed: np.ndarray, jitter: np.ndarray, rep_mask: np.ndarray, duration_s: float
) -> list[Segment]:
    pieces = segment_frames(fs, shots, speed, rep_mask)
    best_sharp = float(np.percentile(fs.sharp, 90)) if len(fs.sharp) else 1.0
    segs: list[Segment] = []
    for a, b, si, is_rep in pieces:
        sl = slice(a, b)
        sharp = float(np.median(fs.sharp[sl]))
        luma = float(np.mean(fs.luma[sl]))
        dark = float(np.mean(fs.dark_frac[sl]))
        bright = float(np.mean(fs.bright_frac[sl]))
        spd = float(np.median(speed[sl]))
        shake = float(np.sqrt(np.mean(jitter[sl] ** 2)))
        reliable = float(np.mean(fs.reliable[sl])) if b > a else 0.0
        rel_sharp = sharp / best_sharp if best_sharp > 0 else 1.0
        moving = spd >= T["pan_speed"]

        seg = Segment(
            start_s=round(a / FPS, 3),
            end_s=round(min(duration_s, b / FPS), 3),
            shot_index=si,
            reposition=is_rep,
        )
        seg.technical = {
            "sharpness": round(sharp, 2), "sharpness_rel": round(rel_sharp, 3),
            "luma": round(luma, 1), "dark_frac": round(dark, 3), "bright_frac": round(bright, 3),
            "camera_speed": round(spd, 5), "shake": round(shake, 5),
            "motion_reliable": round(reliable, 2),
            "camera": "repositioning" if is_rep else ("moving" if moving else "static"),
        }

        # Flags — plain English, shown in the UI.
        flags, fixable = [], []
        if is_rep:
            flags.append("camera_repositioning")
        if shake >= T["shake_bad"] and not is_rep:
            flags.append("shaky")
            fixable.append("stabilise")
        # Soft = clearly less sharp than this file's best moment, or so soft in
        # absolute terms that the whole file must be out of focus.
        soft = sharp < T["soft_abs"] and (rel_sharp < T["soft_rel"] or sharp < T["soft_abs"] / 4)
        if luma < T["very_dark"]:
            soft = False  # can't judge focus in the dark
        if soft and moving:
            flags.append("motion_blur")
        elif soft:
            flags.append("soft_focus")
            fixable.append("sharpen")
        if luma < T["dark"] or dark > 0.5:
            flags.append("dark")
            fixable.append("brighten")
        if bright > T["overexposed_frac"]:
            flags.append("overexposed")
        if moving and not is_rep and shake < T["shake_bad"]:
            flags.append("smooth_movement")  # informational, not a penalty
        seg.flags, seg.fixable = flags, fixable

        # Separate sub-scores (0..1), combined into a technical score only.
        # Absolute sharpness, discounted when well below this file's best.
        sharp_s = _clamp(math.log10(max(sharp, 1) / 8) / math.log10(400 / 8)) * (0.6 + 0.4 * _clamp(rel_sharp))
        stab_s = 1 - _clamp((shake - T["shake_ok"]) / (T["shake_unusable"] - T["shake_ok"]))
        if luma < 70:
            expo_s = _clamp((luma - T["very_dark"]) / (70 - T["very_dark"]))
        elif luma > 200:
            expo_s = _clamp(1 - (luma - 200) / 55)
        else:
            expo_s = 1.0
        expo_s *= 1 - _clamp(bright - 0.15)
        seg.technical.update({"sharp_score": round(sharp_s, 3), "stability_score": round(stab_s, 3),
                              "exposure_score": round(expo_s, 3)})
        seg.score_technical = round(_clamp(0.4 * sharp_s + 0.35 * stab_s + 0.25 * expo_s), 3)
        if is_rep:
            seg.score_technical = round(seg.score_technical * 0.3, 3)

        # Unusable only for the egregious; imperfect footage stays eligible.
        if is_rep:
            seg.usable, seg.unusable_reason = False, "Camera moving between shots"
        elif luma < T["very_dark"]:
            seg.usable, seg.unusable_reason = False, "Too dark to see anything"
        elif sharp < T["very_blurry_abs"]:
            seg.usable, seg.unusable_reason = False, "Completely out of focus"
        elif shake >= T["shake_unusable"]:
            seg.usable, seg.unusable_reason = False, "Too shaky to follow"
        elif seg.duration < 0.5:
            seg.usable, seg.unusable_reason = False, "Too short"

        seg.quality_summary = quality_summary(seg)
        segs.append(seg)
    return segs


def quality_summary(seg: Segment) -> str:
    t = seg.technical
    parts = []
    parts.append("Dark" if "dark" in seg.flags else ("Overexposed" if "overexposed" in seg.flags else "Good lighting"))
    if "camera_repositioning" in seg.flags:
        parts.append("camera moving between shots")
    elif "shaky" in seg.flags:
        parts.append("shaky camera")
    elif t.get("camera") == "moving":
        parts.append("smooth camera movement")
    else:
        parts.append("steady camera")
    if "soft_focus" in seg.flags:
        parts.append("soft focus")
    elif "motion_blur" in seg.flags:
        parts.append("motion blur")
    else:
        parts.append("sharp")
    return ", ".join(parts).capitalize() + "."


# ── Audio ─────────────────────────────────────────────────────────────────


def analyse_audio(src: str, segs: list[Segment], has_audio: bool) -> None:
    if not has_audio:
        for s in segs:
            s.technical["audio"] = {"present": False}
        return
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
        capture_output=True, check=False,
    )
    pcm = np.frombuffer(proc.stdout, np.int16).astype(np.float32) / 32768.0
    sr, win = 16000, 800  # 50 ms windows
    for s in segs:
        chunk = pcm[int(s.start_s * sr): int(s.end_s * sr)]
        if len(chunk) < win:
            s.technical["audio"] = {"present": True, "rms_db": None}
            continue
        frames = chunk[: len(chunk) // win * win].reshape(-1, win)
        rms = np.sqrt(np.mean(frames**2, axis=1)) + 1e-9
        db = 20 * np.log10(rms)
        s.technical["audio"] = {
            "present": True,
            "rms_db": round(float(20 * np.log10(np.sqrt(np.mean(chunk**2)) + 1e-9)), 1),
            "peak_db": round(float(20 * np.log10(np.max(np.abs(chunk)) + 1e-9)), 1),
            "silence_frac": round(float(np.mean(db < -45)), 2),
            "clipping": bool(np.mean(np.abs(chunk) > 0.99) > 0.001),
            "sound_event": bool(len(db) > 4 and float(np.max(db) - np.median(db)) > 15),
        }


# ── Keyframes + embedding ─────────────────────────────────────────────────


def keyframe_times(seg: Segment) -> list[float]:
    d = seg.duration
    return [round(seg.start_s + d * f, 3) for f in (0.2, 0.5, 0.8)]


def grab_keyframes(src: str, times: list[float], width: int = 512, fps: float = 4.0) -> dict[float, np.ndarray]:
    """One decode pass; keep only the frames nearest the requested times."""
    wanted = sorted(set(times))
    if not wanted:
        return {}
    idx_for = {}
    for t in wanted:
        idx_for.setdefault(round(t * fps), []).append(t)
    last = max(idx_for)
    out: dict[float, np.ndarray] = {}
    frame = None
    for i, f in enumerate(decode_frames(src, fps, width, gray=False)):
        frame = f
        if i in idx_for:
            for t in idx_for[i]:
                out[t] = f.copy()
        if i >= last:
            break
    for t in wanted:  # past the end (rounding) → last frame
        if t not in out and frame is not None:
            out[t] = frame.copy()
    return out


def embed(frame_bgr: np.ndarray) -> list[float]:
    """Cheap 40-d visual signature for repetition/similarity checks."""
    hsv = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2HSV)
    h = cv2.calcHist([hsv], [0], None, [16], [0, 180]).ravel()
    s = cv2.calcHist([hsv], [1], None, [4], [0, 256]).ravel()
    v = cv2.calcHist([hsv], [2], None, [4], [0, 256]).ravel()
    g = cv2.resize(cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY), (4, 4), interpolation=cv2.INTER_AREA).ravel()
    vec = np.concatenate([h / (h.sum() + 1e-9), s / (s.sum() + 1e-9), v / (v.sum() + 1e-9), g / 255.0])
    vec = vec - vec.mean()
    n = np.linalg.norm(vec)
    return [round(float(x), 5) for x in (vec / n if n > 0 else vec)]


def jpeg(frame_bgr: np.ndarray, quality: int = 82) -> bytes:
    ok, buf = cv2.imencode(".jpg", frame_bgr, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise RuntimeError("JPEG encode failed")
    return buf.tobytes()


# ── Entry point ───────────────────────────────────────────────────────────


def analyse_technical(
    src: str, duration_s: float, has_audio: bool, on_progress: Callable[[float], None] | None = None
) -> list[Segment]:
    shots = detect_shots(src, duration_s)
    if on_progress:
        on_progress(0.15)
    fs = measure_frames(src, shots, (lambda f: on_progress(0.15 + 0.7 * f)) if on_progress else None, duration_s)
    if len(fs.t) == 0:
        return []
    speed, jitter, rep = camera_motion(fs, shots)
    segs = score_segments(fs, shots, speed, jitter, rep, duration_s)
    analyse_audio(src, segs, has_audio)
    if on_progress:
        on_progress(1.0)
    return segs
