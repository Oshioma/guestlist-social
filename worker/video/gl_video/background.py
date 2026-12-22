"""Background removal and replacement for one shot.

A shot's `background` (video_edit_decisions.background) says what goes behind
the subject: "blur" (the real scene, softened), "colour" (#RRGGBB) or "image"
(a picture in the video-brand bucket). Empty = keep the original.

The subject is cut out by an image-segmentation model (BiRefNet, MIT
licence) on a GPU worker (modal_app.Matter). That produces a "matte": a
black-and-white video, white where the subject is, covering the shot's trim
plus a little extra (crossfades borrow footage past the cut). Mattes are
keyed by the footage and trim, saved in video-derived, and re-used: changing
only the colour or picture never runs the model again.

At render time the matte is laid over the shot's upright cut (render._cut)
before anything else, so framing, colour, text and captions work unchanged.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import subprocess
import tempfile
from collections.abc import Callable

import numpy as np

from . import orient

log = logging.getLogger("gl_video")

MODES = ("blur", "colour", "image")
MATTE_VERSION = 3       # bump when cut-outs are made differently, so old ones are redone
LEAD_S = 0.4           # matte starts this far before the shot, so steadying has real frames to look back on
HANDLE_S = 1.2          # matte runs this far past the shot's end (crossfade handles)
MATTE_LONG_SIDE = 768   # matte resolution; scaled up smoothly when composited
MODEL_ID = "ZhengPeng7/BiRefNet"  # full model: better on liquid and fine edges (keep modal_app.py in step)
MODEL_SIZE = 1024
BRAND = "video-brand"
DERIVED = "video-derived"

Predict = Callable[[np.ndarray], np.ndarray]   # (N,H,W,3) uint8 → (N,H,W) uint8


class BackgroundError(Exception):
    pass


# ── settings ──────────────────────────────────────────────────────────────


def _hex(v) -> str | None:
    s = str(v or "").strip().lstrip("#")
    if len(s) == 3 and all(c in "0123456789abcdefABCDEF" for c in s):
        s = "".join(c * 2 for c in s)
    if len(s) == 6 and all(c in "0123456789abcdefABCDEF" for c in s):
        return f"#{s.upper()}"
    return None


def clean(raw: object) -> dict:
    """The valid part of a shot's background choice ({} = keep original)."""
    if not isinstance(raw, dict) or raw.get("mode") not in MODES:
        return {}
    out: dict = {"mode": raw["mode"]}
    if raw["mode"] == "colour":
        out["colour"] = _hex(raw.get("colour")) or "#FFFFFF"
    if raw["mode"] == "image":
        path = str(raw.get("image_path") or "")
        if not path or ".." in path or path.startswith("/"):
            return {}
        out["image_path"] = path
    keep = keep_below(raw.get("keep_below"))
    if keep is not None:
        out["keep_below"] = keep
    return out


# Steadying the cut-out before it's used:
# - a centred median over 2*STEADY_RADIUS+1 frames removes flashes shorter
#   than STEADY_RADIUS frames (a pour, steam, a patch of background the model
#   is unsure about). tmedian alone shifts its output STEADY_RADIUS frames
#   early and drops frames at both ends, so the clip is padded first: same
#   length, same timing.
# - then each pixel is pushed firmly to subject or background, keeping only a
#   narrow soft band for real edges, so unsure pixels don't shimmer.
STEADY_RADIUS = 4
STEADY = (f"tpad=start={STEADY_RADIUS}:stop={STEADY_RADIUS}:start_mode=clone:stop_mode=clone,"
          f"tmedian=radius={STEADY_RADIUS},lut=c0='clip((val-80)*255/95,0,255)'")

KEEP_FEATHER = 0.04  # soft blend at the keep line, as a share of the frame height


def keep_below(raw: object) -> float | None:
    """Keep everything below this line (share of the frame height, from the
    top) as it was — a table or counter — and only replace what's above it."""
    try:
        v = float(raw)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if math.isnan(v) or v <= 0 or v >= 1:  # off the frame: not set
        return None
    return round(min(0.97, max(0.03, v)), 3)


def matte_lead(start_s: float) -> float:
    """How far before the shot's start its matte begins."""
    return round(min(LEAD_S, max(0.0, float(start_s))), 3)


def matte_key(asset_id: str, start_s: float, end_s: float, rotation: int) -> str:
    """Same footage + trim + turn → same cut-out."""
    raw = json.dumps([asset_id, round(float(start_s), 3), round(float(end_s), 3), orient.normalise(rotation), MODEL_ID,
                      MATTE_VERSION])
    return hashlib.sha1(raw.encode()).hexdigest()[:16]


def matte_path(client_id, project_id, asset_id: str, key: str) -> str:
    return f"{client_id}/{project_id}/mattes/{asset_id}-{key}.mp4"


def matte_size(src_w: int, src_h: int, long_side: int = MATTE_LONG_SIDE) -> tuple[int, int]:
    """Matte frame size: upright aspect, long side capped, even numbers."""
    scale = min(1.0, long_side / max(src_w, src_h, 1))
    w = max(2, round(src_w * scale / 2) * 2)
    h = max(2, round(src_h * scale / 2) * 2)
    return w, h


# ── cutting out the subject (GPU worker) ────────────────────────────────────


def _fps(src: str) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate,r_frame_rate",
         "-of", "json", src], capture_output=True, text=True, check=False).stdout
    try:
        stream = (json.loads(out).get("streams") or [{}])[0]
    except json.JSONDecodeError:
        return 30.0
    for k in ("avg_frame_rate", "r_frame_rate"):
        num, _, den = str(stream.get(k) or "0/0").partition("/")
        try:
            f = float(num) / float(den or 1)
        except (ValueError, ZeroDivisionError):
            continue
        if 1 <= f <= 240:
            return f
    return 30.0


def compute_matte(src: str, start_s: float, dur_s: float, rotation: int, src_w: int, src_h: int,
                  out_path: str, predict: Predict, batch: int = 8,
                  on_progress: Callable[[float], None] | None = None) -> int:
    """Cut the subject out of `src` from start_s for dur_s (upright), write
    the matte video to out_path at the source frame rate. Returns frames."""
    w, h = matte_size(src_w, src_h)
    fps = _fps(src)
    turn = orient.ffmpeg_filter(rotation)
    # fps=: phone footage often changes frame rate mid-clip. Resample to a
    # steady rate so matte frame i is exactly start + i/fps on the clip's own
    # clock; otherwise the cut-out drifts out of step with the shot.
    vf = (f"{turn}," if turn else "") + f"fps={fps:.5f},scale={w}:{h}:flags=area,format=rgb24"
    reader = subprocess.Popen(
        ["ffmpeg", "-nostdin", "-v", "error", "-ss", f"{start_s:.3f}", "-i", src, "-t", f"{dur_s:.3f}",
         "-map", "0:v:0", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        stdout=subprocess.PIPE)
    writer = subprocess.Popen(
        ["ffmpeg", "-nostdin", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{w}x{h}",
         "-framerate", f"{fps:.5f}", "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16",
         "-pix_fmt", "yuv420p", "-movflags", "+faststart", out_path],
        stdin=subprocess.PIPE)
    frame_bytes = w * h * 3
    total = max(1, int(dur_s * fps))
    done = 0
    prev: np.ndarray | None = None
    try:
        assert reader.stdout is not None and writer.stdin is not None
        while True:
            frames = []
            for _ in range(batch):
                buf = reader.stdout.read(frame_bytes)
                if len(buf) < frame_bytes:
                    break
                frames.append(np.frombuffer(buf, np.uint8).reshape(h, w, 3))
            if not frames:
                break
            mattes = predict(np.stack(frames))
            for m in mattes:
                m = m.astype(np.float32)
                # Light smoothing over time: steadies flicker without trailing.
                if prev is not None:
                    m = 0.75 * m + 0.25 * prev
                prev = m
                writer.stdin.write(np.clip(m, 0, 255).astype(np.uint8).tobytes())
            done += len(frames)
            if on_progress:
                on_progress(min(1.0, done / total))
        writer.stdin.close()
        if writer.wait() != 0:
            raise BackgroundError("Couldn't save the cut-out")
    finally:
        if reader.poll() is None:
            reader.kill()
        reader.wait()
        if writer.poll() is None:
            writer.kill()
    if done == 0:
        raise BackgroundError("Couldn't read this footage to cut out the subject")
    return done


def load_model(device: str = "cuda") -> Predict:
    """BiRefNet → predict(frames) for the GPU worker."""
    import torch
    import torch.nn.functional as F
    from transformers import AutoModelForImageSegmentation

    torch.set_float32_matmul_precision("high")
    model = AutoModelForImageSegmentation.from_pretrained(MODEL_ID, trust_remote_code=True)
    half = device.startswith("cuda")
    model = model.to(device).eval()
    if half:
        model = model.half()
    mean = torch.tensor([0.485, 0.456, 0.406], device=device).view(1, 3, 1, 1)
    std = torch.tensor([0.229, 0.224, 0.225], device=device).view(1, 3, 1, 1)

    @torch.inference_mode()
    def predict(frames: np.ndarray) -> np.ndarray:
        _, h, w, _ = frames.shape
        x = torch.from_numpy(frames).to(device).permute(0, 3, 1, 2).float() / 255.0
        x = F.interpolate(x, size=(MODEL_SIZE, MODEL_SIZE), mode="bilinear", align_corners=False)
        x = (x - mean) / std
        if half:
            x = x.half()
        out = model(x)
        pred = out[-1] if isinstance(out, list | tuple) else out
        pred = torch.sigmoid(pred.float())
        pred = F.interpolate(pred, size=(h, w), mode="bilinear", align_corners=False)
        return (pred[:, 0] * 255).clamp(0, 255).byte().cpu().numpy()

    return predict


# ── putting a new background behind the subject (CPU, at render) ───────────


def composite_graph(mode: str, w: int, h: int, colour: str | None = None, has_image: bool = False,
                    keep: float | None = None, lead: float = 0.0) -> str:
    """filter_complex for inputs 0 = shot, 1 = matte, [2 = image] → [v].
    With `keep`, everything below that line stays too (soft edge)."""
    hold = ""
    if keep is not None:
        k, f = keep_below(keep), KEEP_FEATHER
        if k is not None:
            hold = f",geq=lum='max(p(X,Y),255*clip((Y/H-{k:.3f})/{f}+0.5,0,1))'"
    # Steady first (using the lead-in frames too), then drop the lead-in.
    skip = f",trim=start={lead:.3f},setpts=PTS-STARTPTS" if lead > 0 else ""
    m = f"[1:v]format=gray,{STEADY}{skip},gblur=sigma=1.0{hold}[m0];[m0][0:v]scale2ref=flags=bicubic[m][fg0];[fg0]split[fg][bs]"
    if mode == "blur":
        sigma = max(8.0, w / 45)
        bg = f"[bs]gblur=sigma={sigma:.1f},eq=brightness=-0.03[bg]"
    elif mode == "colour":
        c = (_hex(colour) or "#FFFFFF").lstrip("#")
        bg = f"[bs]drawbox=x=0:y=0:w=iw:h=ih:color=0x{c}@1:t=fill[bg]"
    elif mode == "image" and has_image:
        bg = (f"[bs]nullsink;[2:v]scale={w}:{h}:force_original_aspect_ratio=increase,"
              f"crop={w}:{h},setsar=1,format=yuv420p[bg]")
    else:
        raise BackgroundError(f"Unknown background {mode}")
    return f"{m};{bg};[fg][m]alphamerge[cut];[bg][cut]overlay=shortest=1:format=auto,format=yuv420p[v]"


def _size(path: str) -> tuple[int, int] | None:
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                          "-of", "csv=p=0:s=x", path], capture_output=True, text=True, check=False).stdout.strip()
    try:
        w, h = (int(x) for x in out.split("x")[:2])
        return w, h
    except ValueError:
        return None


def apply(raw: str, setting: dict, matte: str, w: int, h: int, dur: float, out_path: str,
          image: str | None = None, lead: float = 0.0) -> str:
    """Write `raw` with its background replaced to out_path (audio kept)."""
    mode = setting.get("mode")
    real = _size(raw)  # the cut may come from the preview file, not the original
    if real:
        w, h = real
    inputs = ["-i", raw, "-i", matte]
    if mode == "image":
        if not image:
            raise BackgroundError("The background picture is missing")
        inputs += ["-loop", "1", "-i", image]
    graph = composite_graph(mode, w, h, setting.get("colour"), has_image=bool(image),
                            keep=setting.get("keep_below"), lead=lead)
    cmd = ["ffmpeg", "-nostdin", "-y", "-v", "error", *inputs, "-filter_complex", graph,
           "-map", "[v]", "-map", "0:a:0?", "-t", f"{dur:.3f}",
           "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-c:a", "copy", out_path]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise BackgroundError(f"Couldn't replace the background: {proc.stderr.strip()[-300:]}")
    return out_path


def preview_still(src: str, start_s: float, dur_s: float, rotation: int, src_w: int, src_h: int,
                  setting: dict, matte: str, out_jpg: str, image: str | None = None) -> None:
    """One frame from the middle of the shot with the new background."""
    w, h = matte_size(src_w, src_h, 1080)
    t = max(0.0, dur_s / 2)
    with tempfile.TemporaryDirectory() as tmp:
        clip = os.path.join(tmp, "clip.mp4")
        turn = orient.ffmpeg_filter(rotation)
        vf = (f"{turn}," if turn else "") + f"scale={w}:{h},format=yuv420p"
        subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-ss", f"{start_s:.3f}", "-i", src,
                        "-t", f"{dur_s:.3f}", "-map", "0:v:0", "-vf", vf, "-an", "-c:v", "libx264",
                        "-preset", "ultrafast", "-crf", "14", clip], check=True, capture_output=True)
        comp = os.path.join(tmp, "comp.mp4")
        apply(clip, setting, matte, w, h, dur_s, comp, image, lead=matte_lead(start_s))
        subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", "-ss", f"{t:.3f}", "-i", comp,
                        "-frames:v", "1", "-q:v", "3", out_jpg], check=True, capture_output=True)


# ── the "matte" job (CPU runner; the model itself runs on the GPU worker) ───


def _remote_matte(src: str, start_s: float, dur_s: float, rotation: int, src_w: int, src_h: int,
                  dest: str) -> dict:
    """Run compute_matte on the GPU worker, which uploads the result to
    video-derived/dest. Returns {"frames", "seconds"}."""
    if os.environ.get("VIDEO_MATTE_LOCAL"):  # local development: run on this machine's CPU
        from .supa import Supa

        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "matte.mp4")
            frames = compute_matte(src, start_s, dur_s, rotation, src_w, src_h, out, load_model("cpu"))
            Supa().upload_file(DERIVED, dest, out, "video/mp4")
        return {"frames": frames, "seconds": 0.0}
    import modal

    matter = modal.Cls.from_name("guestlist-video", "Matter")
    return matter().matte.remote(src, start_s, dur_s, rotation, src_w, src_h, dest)


REMOTE: Callable[..., dict] = _remote_matte   # tests swap this out


def ensure_matte(supa, decision: dict, asset: dict, project: dict, on_progress=None) -> dict:
    """The shot's cut-out, made on the GPU worker if this trim hasn't got one.
    Returns the matte record {key, path}."""
    from . import costs

    rotation = orient.normalise(asset.get("upright_turn"))
    start, end = float(decision["src_start_s"]), float(decision["src_end_s"])
    key = matte_key(asset["id"], start, end, rotation)
    have = (decision.get("background") or {}).get("matte") or {}
    if have.get("key") == key and have.get("path"):
        return {"key": key, "path": have["path"]}
    w0, h0 = int(asset.get("width") or 1920), int(asset.get("height") or 1080)
    src_w, src_h = orient.display_size(w0, h0, rotation)
    total = float(asset.get("duration_s") or 0) or (end + HANDLE_S)
    begin = start - matte_lead(start)
    dur = max(0.2, min(end + HANDLE_S, total) - begin)
    if asset.get("proxy_path"):
        src = supa.signed_url(DERIVED, asset["proxy_path"], 2 * 3600)
    elif asset.get("storage_path") and not asset.get("original_deleted_at"):
        src = supa.signed_url("video-originals", asset["storage_path"], 2 * 3600)
    else:
        raise BackgroundError("The footage for this shot is no longer available")
    path = matte_path(project["client_id"], project["id"], asset["id"], key)
    if on_progress:
        on_progress(10, "Cutting out the subject")
    result = REMOTE(src, begin, dur, rotation, src_w, src_h, path) or {}
    secs = float(result.get("seconds") or 0)
    if secs > 0:
        costs.record("gpu", "l4", requests=int(secs + 0.999))
    return {"key": key, "path": path}


def _image_local(supa, setting: dict, tmp: str) -> str | None:
    if setting.get("mode") != "image":
        return None
    path = os.path.join(tmp, "bg" + os.path.splitext(setting["image_path"])[1].lower())
    supa.download(BRAND, setting["image_path"], path)
    return path


def handle_matte(job) -> None:
    """Make (or re-use) a shot's cut-out, then a preview still of the shot
    with its chosen background."""
    supa = job.supa
    decision_id = (job.row.get("payload") or {}).get("decision_id")
    d = supa.select_one("video_edit_decisions", {"id": decision_id}) if decision_id else None
    if not d or not clean(d.get("background")):
        return  # background removed meanwhile
    reel = supa.select_one("video_reels", {"id": d["reel_id"]}, "id,project_id")
    project = supa.select_one("video_projects", {"id": reel["project_id"]}, "id,client_id") if reel else None
    asset = supa.select_one(
        "video_assets", {"id": d["asset_id"]},
        "id,width,height,duration_s,upright_turn,proxy_path,storage_path,original_deleted_at")
    if not project or not asset:
        return

    def mark(values: dict) -> dict:
        fresh = supa.select_one("video_edit_decisions", {"id": d["id"]}, "background") or {}
        bg = dict(fresh.get("background") or {})
        bg["matte"] = {**(bg.get("matte") or {}), **values}
        supa.update("video_edit_decisions", {"id": d["id"]}, {"background": bg})
        return bg

    mark({"status": "working", "error": None})
    try:
        m = ensure_matte(supa, d, asset, project, on_progress=lambda p, msg: job.progress(p, msg, force=True))
        mark({"key": m["key"], "path": m["path"]})
        job.progress(85, "Making a preview", force=True)
        rotation = orient.normalise(asset.get("upright_turn"))
        src_w, src_h = orient.display_size(int(asset.get("width") or 1920), int(asset.get("height") or 1080), rotation)
        src = (supa.signed_url(DERIVED, asset["proxy_path"]) if asset.get("proxy_path")
               else supa.signed_url("video-originals", asset["storage_path"]))
        start, end = float(d["src_start_s"]), float(d["src_end_s"])
        with tempfile.TemporaryDirectory() as tmp:
            matte = os.path.join(tmp, "matte.mp4")
            supa.download(DERIVED, m["path"], matte)
            shown = None
            # Preview with whatever is chosen now; if it changes while the
            # preview is made (a new colour picked), make it again.
            for _ in range(3):
                fresh = supa.select_one("video_edit_decisions", {"id": d["id"]}, "background") or {}
                setting = clean(fresh.get("background"))
                if not setting or setting == shown:
                    break
                jpg = os.path.join(tmp, "preview.jpg")
                preview_still(src, start, end - start, rotation, src_w, src_h, setting, matte, jpg,
                              _image_local(supa, setting, tmp))
                stamp = hashlib.sha1(json.dumps(setting, sort_keys=True).encode()).hexdigest()[:8]
                preview = f"{project['client_id']}/{project['id']}/mattes/{d['id']}-{m['key']}-{stamp}.jpg"
                supa.upload_file(DERIVED, preview, jpg, "image/jpeg")
                mark({"status": "ready", "preview_path": preview, "for": setting, "error": None})
                shown = setting
    except Exception as err:
        mark({"status": "failed", "error": str(err)[:300]})
        raise
