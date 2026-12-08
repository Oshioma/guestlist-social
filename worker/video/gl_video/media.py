"""Pure FFmpeg helpers: probe, validate, thumbnail, preview proxy.

Every function takes a local path *or* an https URL (FFmpeg reads signed
Storage URLs with range requests, so multi-GB originals are never downloaded
in full just to read their metadata). Originals are only ever read.
"""

from __future__ import annotations

import json
import re
import subprocess
from collections.abc import Callable
from dataclasses import dataclass, field
from fractions import Fraction

# Decodable by the worker's FFmpeg build. Anything else is rejected up front
# with a clear message instead of failing halfway through analysis.
SUPPORTED_VIDEO_CODECS = {"h264", "hevc", "vp8", "vp9", "av1", "prores", "mpeg4", "mjpeg", "dnxhd"}
HDR_TRANSFERS = {"smpte2084", "arib-std-b67"}
MAX_DURATION_S = 3 * 60 * 60
MIN_DURATION_S = 0.3
PROXY_SHORT_SIDE = 720


class MediaError(Exception):
    """A problem with the file itself. Retrying won't help."""


@dataclass
class ProbeResult:
    duration_s: float
    width: int  # display width (after rotation)
    height: int
    fps: float | None
    video_codec: str
    audio_codec: str | None
    has_audio: bool
    rotation: int
    is_hdr: bool
    raw: dict = field(repr=False)

    def as_asset_update(self) -> dict:
        v = _video_stream(self.raw) or {}
        fmt = self.raw.get("format", {})
        return {
            "duration_s": round(self.duration_s, 3),
            "width": self.width,
            "height": self.height,
            "fps": round(self.fps, 3) if self.fps else None,
            "video_codec": self.video_codec,
            "audio_codec": self.audio_codec,
            "has_audio": self.has_audio,
            "rotation": self.rotation,
            "metadata": {
                "container": fmt.get("format_name"),
                "bit_rate": _int(fmt.get("bit_rate")),
                "pix_fmt": v.get("pix_fmt"),
                "color_transfer": v.get("color_transfer"),
                "profile": v.get("profile"),
                "is_hdr": self.is_hdr,
                "creation_time": (fmt.get("tags") or {}).get("creation_time"),
            },
        }


def _int(v) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _video_stream(raw: dict) -> dict | None:
    for s in raw.get("streams", []):
        if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic"):
            return s
    return None


def _rate(value: str | None) -> float | None:
    if not value or value in ("0/0", "0"):
        return None
    try:
        f = float(Fraction(value))
    except (ValueError, ZeroDivisionError):
        return None
    return f if 0 < f <= 240 else None


def _rotation(stream: dict) -> int:
    rot = None
    for sd in stream.get("side_data_list") or []:
        if "rotation" in sd:
            rot = sd["rotation"]
    if rot is None:
        rot = (stream.get("tags") or {}).get("rotate")
    try:
        return int(float(rot)) % 360 if rot is not None else 0
    except (TypeError, ValueError):
        return 0


def probe(src: str, timeout: int = 120) -> ProbeResult:
    proc = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", src],
        capture_output=True,
        check=False,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        raise MediaError("This file couldn't be read as a video. It may be damaged or still uploading.")
    raw = json.loads(proc.stdout or "{}")
    v = _video_stream(raw)
    if not v:
        raise MediaError("No video track found in this file.")

    codec = (v.get("codec_name") or "").lower()
    if codec not in SUPPORTED_VIDEO_CODECS:
        raise MediaError(f"Unsupported video format ({codec or 'unknown'}). Export as H.264 or H.265 MP4/MOV.")

    duration = None
    for cand in ((raw.get("format") or {}).get("duration"), v.get("duration")):
        try:
            duration = float(cand)
            break
        except (TypeError, ValueError):
            continue
    if duration is None or duration < MIN_DURATION_S:
        raise MediaError("This video is too short or has no duration.")
    if duration > MAX_DURATION_S:
        raise MediaError("Videos longer than 3 hours aren't supported — split the file first.")

    w, h = int(v.get("width") or 0), int(v.get("height") or 0)
    if w <= 0 or h <= 0:
        raise MediaError("This video has no picture size.")
    rot = _rotation(v)
    if rot in (90, 270):
        w, h = h, w

    audio = next((s for s in raw.get("streams", []) if s.get("codec_type") == "audio"), None)
    return ProbeResult(
        duration_s=duration,
        width=w,
        height=h,
        fps=_rate(v.get("avg_frame_rate")) or _rate(v.get("r_frame_rate")),
        video_codec=codec,
        audio_codec=(audio or {}).get("codec_name"),
        has_audio=audio is not None,
        rotation=rot,
        is_hdr=(v.get("color_transfer") or "") in HDR_TRANSFERS,
        raw=raw,
    )


def _ffmpeg_has_filter(name: str) -> bool:
    out = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True, check=False).stdout
    return re.search(rf"\s{re.escape(name)}\s", out) is not None


def _tonemap_chain() -> str:
    # HDR (iPhone Dolby Vision/HLG, etc.) → SDR so previews don't look grey.
    if _ffmpeg_has_filter("zscale") and _ffmpeg_has_filter("tonemap"):
        return (
            "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
            "tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,"
        )
    return ""


def _scale_expr(short_side: int) -> str:
    # Shorter side → short_side (never upscale); keep aspect, even dimensions.
    s = short_side
    return (
        f"scale=w='if(gte(iw,ih),-2,min({s},iw))':h='if(gte(iw,ih),min({s},ih),-2)'"
        ":flags=bicubic"
    )


def make_thumbnail(src: str, out_path: str, info: ProbeResult, width: int = 640) -> None:
    at = min(1.0, info.duration_s * 0.1)
    vf = (_tonemap_chain() if info.is_hdr else "") + f"scale={width}:-2,format=yuvj420p"
    _run(
        ["ffmpeg", "-nostdin", "-y", "-v", "error", "-ss", f"{at:.3f}", "-i", src,
         "-frames:v", "1", "-vf", vf, "-q:v", "3", out_path],
        "Couldn't make a thumbnail.",
    )


def make_proxy(
    src: str,
    out_path: str,
    info: ProbeResult,
    on_progress: Callable[[float], None] | None = None,
) -> None:
    """Low-res H.264/AAC MP4 that plays in every browser (HEVC/ProRes don't)."""
    vf = (_tonemap_chain() if info.is_hdr else "") + _scale_expr(PROXY_SHORT_SIDE) + ",format=yuv420p"
    cmd = [
        "ffmpeg", "-nostdin", "-y", "-v", "error", "-i", src,
        "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", vf, "-fpsmax", "30",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-profile:v", "high",
        "-c:a", "aac", "-b:a", "96k", "-ac", "2",
        "-movflags", "+faststart",
        "-progress", "pipe:1", "-nostats",
        out_path,
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    assert proc.stdout is not None
    for line in proc.stdout:
        if on_progress and line.startswith("out_time_us="):
            try:
                us = int(line.split("=", 1)[1])
                on_progress(max(0.0, min(1.0, us / 1e6 / info.duration_s)))
            except ValueError:
                pass
    stderr = proc.stderr.read() if proc.stderr else ""
    if proc.wait() != 0:
        raise RuntimeError(f"Preview encode failed: {stderr[-500:]}")


def _run(cmd: list[str], message: str) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"{message} {proc.stderr[-500:]}")
