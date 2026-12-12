"""Which way is up? Clips filmed with the camera turned on its side.

Many cameras (Canon, Sony, most cinema cameras) don't write a rotation flag
when held vertically: the file is landscape and the picture is sideways.
Phones do write one, and media.py already honours it, so this is only for
the picture itself.

`rotation` is how far to turn the picture clockwise to make it upright:
0, 90, 180 or 270. It is decided once per file, from a few frames:
  * faces: when the YuNet model finds faces, try all four turns and keep the
    one where faces are found (faces are only detected upright, so this is
    reliable and also gets the direction right);
  * otherwise the vision model says which edge of each frame is the real top
    (sky, ceiling, heads, upright text), and the majority wins.
When unsure it stays 0: a wrongly rotated clip is worse than an unrotated one.
"""

from __future__ import annotations

from collections.abc import Callable

import numpy as np

ROTATIONS = (0, 90, 180, 270)
UP_TO_ROTATION = {"top": 0, "left": 90, "bottom": 180, "right": 270}


def normalise(deg: object) -> int:
    try:
        d = int(deg) % 360
    except (TypeError, ValueError):
        return 0
    return d if d in ROTATIONS else 0


def rotate_frame(frame: np.ndarray, deg: int) -> np.ndarray:
    """Turn an image `deg` degrees clockwise. Pure."""
    deg = normalise(deg)
    if deg == 0:
        return frame
    return np.ascontiguousarray(np.rot90(frame, k=-(deg // 90)))


def ffmpeg_filter(deg: int) -> str:
    """FFmpeg filter that turns the picture `deg` clockwise ('' for none). Pure."""
    return {0: "", 90: "transpose=clock", 180: "hflip,vflip", 270: "transpose=cclock"}[normalise(deg)]


def display_size(w: int, h: int, deg: int) -> tuple[int, int]:
    """Width/height after turning. Pure."""
    return (h, w) if normalise(deg) in (90, 270) else (w, h)


def from_votes(votes: list[tuple[int, float]], min_share: float = 0.6, min_votes: int = 2) -> int:
    """Weighted majority of (rotation, confidence) votes; 0 unless one turn
    clearly wins. Pure."""
    if len(votes) < min_votes:
        return 0
    weight = {r: 0.0 for r in ROTATIONS}
    for r, conf in votes:
        weight[normalise(r)] += max(0.0, min(1.0, float(conf)))
    total = sum(weight.values())
    if total <= 0:
        return 0
    best = max(ROTATIONS, key=lambda r: weight[r])
    return best if weight[best] / total >= min_share else 0


def face_rotation(frames: list[np.ndarray], detect: Callable[[np.ndarray], list]) -> int | None:
    """Turn under which faces are found, if faces settle it; None when they
    don't (no faces, or faces found in several turns)."""
    hits = {r: 0 for r in ROTATIONS}
    for f in frames:
        found = [r for r in ROTATIONS if detect(rotate_frame(f, r))]
        if len(found) == 1:
            hits[found[0]] += 1
    best = max(ROTATIONS, key=lambda r: hits[r])
    others = sum(v for r, v in hits.items() if r != best)
    if hits[best] >= 1 and hits[best] >= 3 * others:
        return best
    return None


def detect(frames: list[np.ndarray], vision=None, detect_faces: Callable[[np.ndarray], list] | None = None) -> int:
    """Rotation for a clip from a few of its frames (BGR, as stored)."""
    if not frames:
        return 0
    if detect_faces is not None:
        by_face = face_rotation(frames, detect_faces)
        if by_face is not None:
            return by_face
    ask = getattr(vision, "orientation", None) if vision is not None else None
    if ask is None:
        return 0
    answers = ask([_jpeg(f) for f in frames])
    votes = [(UP_TO_ROTATION.get(str(a.get("up")), 0), float(a.get("confidence", 0.5)))
             for a in answers if isinstance(a, dict) and str(a.get("up")) in UP_TO_ROTATION]
    return from_votes(votes)


def rotate_jpeg(data: bytes, deg: int, quality: int = 82) -> bytes:
    """Turn a JPEG `deg` clockwise (thumbnails made before the turn was known)."""
    import cv2

    deg = normalise(deg)
    if deg == 0:
        return data
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return data
    return _jpeg(rotate_frame(img, deg), quality)


def _jpeg(frame: np.ndarray, quality: int = 80) -> bytes:
    import cv2

    ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, quality])
    return buf.tobytes() if ok else b""
