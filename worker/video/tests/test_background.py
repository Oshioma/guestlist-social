"""Background removal/replacement: settings, the cut-out pipeline (with a
stand-in model), compositing each background, renders and the matte job."""

import os
import shutil
import subprocess

import numpy as np
import pytest

from gl_video import background as bgm
from gl_video import render


def ff(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", *args], check=True)


def frame_rgb(path, t=0.5, size=None):
    """One frame as an RGB array (optionally scaled)."""
    vf = f"scale={size[0]}:{size[1]}," if size else ""
    w, h = size or bgm._size(path)
    seek = ["-ss", str(t)] if t is not None else []
    out = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *seek, "-i", path, "-frames:v", "1",
                          "-vf", vf + "format=rgb24", "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(out, np.uint8).reshape(h, w, 3)


def left_half(frames: np.ndarray) -> np.ndarray:
    """Stand-in model: the subject is the left half of the picture."""
    n, h, w, _ = frames.shape
    m = np.zeros((n, h, w), np.uint8)
    m[:, :, : w // 2] = 255
    return m


# ── settings ────────────────────────────────────────────────────────────────


def test_clean():
    assert bgm.clean(None) == {}
    assert bgm.clean({"mode": "none"}) == {}
    assert bgm.clean({"mode": "blur", "junk": 1}) == {"mode": "blur"}
    assert bgm.clean({"mode": "colour", "colour": "f00"}) == {"mode": "colour", "colour": "#FF0000"}
    assert bgm.clean({"mode": "colour", "colour": "nope"}) == {"mode": "colour", "colour": "#FFFFFF"}
    assert bgm.clean({"mode": "image", "image_path": "7/backgrounds/a.jpg"}) == {
        "mode": "image", "image_path": "7/backgrounds/a.jpg"}
    assert bgm.clean({"mode": "image", "image_path": "../x.jpg"}) == {}
    assert bgm.clean({"mode": "image"}) == {}


def test_matte_key_and_size():
    k = bgm.matte_key("a1", 1.0, 3.0, 0)
    assert k == bgm.matte_key("a1", 1.0004, 3.0, 360)       # same trim, same turn
    assert k != bgm.matte_key("a1", 1.0, 3.5, 0)            # new trim → new cut-out
    assert k != bgm.matte_key("a1", 1.0, 3.0, 90)
    assert bgm.matte_size(3840, 2160) == (768, 432)
    assert bgm.matte_size(1080, 1920) == (432, 768)
    assert bgm.matte_size(320, 240) == (320, 240)             # never upscaled


# ── cut-out ─────────────────────────────────────────────────────────────────


def test_compute_matte_frames_and_values(clips, tmp_path):
    out = str(tmp_path / "m.mp4")
    seen = []

    def predict(frames):
        seen.append(frames.shape)
        return left_half(frames)

    n = bgm.compute_matte(clips["h264"], 1.0, 1.5, 0, 1920, 1080, out, predict, batch=8)
    assert 40 <= n <= 50                                     # 1.5 s at 30 fps
    assert seen[0][1:] == (432, 768, 3)                      # model sees the small upright frame
    f = frame_rgb(out, 0.5)
    assert f.shape[:2] == (432, 768)
    assert f[:, :300].mean() > 230 and f[:, 470:].mean() < 25


def test_compute_matte_sideways_is_upright(clips, tmp_path):
    out = str(tmp_path / "m.mp4")
    bgm.compute_matte(clips["h264"], 0, 0.5, 90, 1080, 1920, out, left_half)
    assert bgm._size(out) == (432, 768)


def test_compute_matte_unreadable(tmp_path):
    with pytest.raises(bgm.BackgroundError):
        bgm.compute_matte(str(tmp_path / "missing.mp4"), 0, 1, 0, 640, 360, str(tmp_path / "m.mp4"), left_half)


# ── compositing ─────────────────────────────────────────────────────────────


@pytest.fixture
def shot_and_matte(clips, tmp_path):
    raw = str(tmp_path / "raw.mp4")
    ff("-i", clips["h264"], "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "pcm_s16le", raw)
    matte = str(tmp_path / "matte.mp4")
    bgm.compute_matte(clips["h264"], 0, 2 + bgm.HANDLE_S, 0, 1920, 1080, matte, left_half)
    return raw, matte


def test_colour_background(shot_and_matte, tmp_path):
    raw, matte = shot_and_matte
    out = bgm.apply(raw, {"mode": "colour", "colour": "#FF0000"}, matte, 1920, 1080, 2.0, str(tmp_path / "o.mp4"))
    f, orig = frame_rgb(out, 1.0, (480, 270)), frame_rgb(raw, 1.0, (480, 270))
    right = f[:, 300:].reshape(-1, 3).mean(0)
    assert right[0] > 200 and right[1] < 40 and right[2] < 40  # behind the subject: red
    assert np.abs(f[:, :200].astype(int) - orig[:, :200]).mean() < 12  # the subject is untouched
    # Sound kept, length kept.
    assert render._has_audio_stream(out)
    assert abs(render._duration(out) - 2.0) < 0.15


def test_image_background(shot_and_matte, tmp_path):
    raw, matte = shot_and_matte
    pic = str(tmp_path / "blue.png")
    ff("-f", "lavfi", "-i", "color=c=0x0000FF:s=800x800", "-frames:v", "1", pic)
    out = bgm.apply(raw, {"mode": "image", "image_path": "7/backgrounds/blue.png"}, matte, 1920, 1080, 2.0,
                    str(tmp_path / "o.mp4"), image=pic)
    right = frame_rgb(out, 1.0, (480, 270))[:, 300:].reshape(-1, 3).mean(0)
    assert right[2] > 200 and right[0] < 40


def test_image_background_needs_picture(shot_and_matte, tmp_path):
    raw, matte = shot_and_matte
    with pytest.raises(bgm.BackgroundError):
        bgm.apply(raw, {"mode": "image", "image_path": "x.png"}, matte, 1920, 1080, 2.0, str(tmp_path / "o.mp4"))


def test_blur_background(shot_and_matte, tmp_path):
    raw, matte = shot_and_matte
    out = bgm.apply(raw, {"mode": "blur"}, matte, 1920, 1080, 2.0, str(tmp_path / "o.mp4"))
    f, orig = frame_rgb(out, 1.0, (480, 270)).astype(int), frame_rgb(raw, 1.0, (480, 270)).astype(int)
    detail = lambda a: np.abs(np.diff(a, axis=1)).mean()
    assert detail(f[:, 300:]) < 0.6 * detail(orig[:, 300:])  # background softened
    assert np.abs(f[:, :200] - orig[:, :200]).mean() < 12    # subject sharp


def test_preview_still(clips, shot_and_matte, tmp_path):
    _, matte = shot_and_matte
    jpg = str(tmp_path / "p.jpg")
    bgm.preview_still(clips["h264"], 0, 2.0, 0, 1920, 1080, {"mode": "colour", "colour": "#00FF00"}, matte, jpg)
    f = frame_rgb(jpg, None)
    assert f.shape[:2] == (608, 1080)                        # preview capped at 1080 px wide
    assert f[:, int(f.shape[1] * 0.7):, 1].mean() > 200      # green on the right


def test_render_shot_swaps_background(clips, shot_and_matte, tmp_path):
    _, matte = shot_and_matte
    shot = render.Shot(src=clips["h264"], start_s=0, end_s=2, src_w=1920, src_h=1080,
                       background={"mode": "colour", "colour": "#FF0000"}, matte=matte)
    out = str(tmp_path / "shot.mp4")
    render.render_shot(shot, "16:9", out, str(tmp_path), 0)
    f = frame_rgb(out, 1.0, (480, 270))
    right = f[:, 330:].reshape(-1, 3).mean(0)
    assert right[0] > 180 and right[1] < 60


# ── the matte job ──────────────────────────────────────────────────────────


class FakeSupa:
    def __init__(self, files):
        self.files = dict(files)   # storage path → local file
        self.uploaded = {}
        self.tables = {
            "video_edit_decisions": {"d1": {
                "id": "d1", "reel_id": "r1", "asset_id": "a1", "src_start_s": 0.0, "src_end_s": 1.5,
                "background": {"mode": "colour", "colour": "#FF0000"}}},
            "video_reels": {"r1": {"id": "r1", "project_id": "p1"}},
            "video_projects": {"p1": {"id": "p1", "client_id": 7}},
            "video_assets": {"a1": {"id": "a1", "width": 1920, "height": 1080, "duration_s": 4.0, "upright_turn": 0,
                                    "proxy_path": "7/p1/a1/proxy.mp4", "storage_path": "7/p1/a1.mp4",
                                    "original_deleted_at": None}},
        }

    def select_one(self, table, match, columns="*"):
        r = self.tables[table].get(match["id"])
        return dict(r) if r else None

    def update(self, table, match, values):
        self.tables[table][match["id"]].update(values)

    def signed_url(self, bucket, path, expires_in=0):
        return self.files[path]

    def download(self, bucket, path, local):
        shutil.copy(self.files[path], local)

    def upload_file(self, bucket, path, local, ct):
        keep = local + ".kept"
        shutil.copy(local, keep)
        self.files[path] = keep
        self.uploaded[path] = ct


class Job:
    def __init__(self, supa):
        self.supa = supa
        self.row = {"id": "j1", "payload": {"decision_id": "d1"}}

    def progress(self, *a, **k):
        pass


@pytest.fixture
def fake_remote(monkeypatch, tmp_path):
    calls = []

    def remote(src, start, dur, rotation, w, h, dest):
        calls.append((start, dur, rotation, w, h, dest))
        out = str(tmp_path / f"remote{len(calls)}.mp4")
        frames = bgm.compute_matte(src, start, dur, rotation, w, h, out, left_half)
        remote.supa.files[dest] = out
        return {"frames": frames, "seconds": 2.5}

    monkeypatch.setattr(bgm, "REMOTE", remote)
    remote.calls = calls
    return remote


def test_matte_job_makes_cutout_and_preview(clips, fake_remote):
    supa = FakeSupa({"7/p1/a1/proxy.mp4": clips["h264"]})
    fake_remote.supa = supa
    from gl_video import costs

    costs.take()
    bgm.handle_matte(Job(supa))
    m = supa.tables["video_edit_decisions"]["d1"]["background"]["matte"]
    assert m["status"] == "ready" and m["error"] is None
    assert m["path"].startswith("7/p1/mattes/a1-") and m["path"] in supa.files
    assert m["preview_path"] in supa.uploaded and supa.uploaded[m["preview_path"]] == "image/jpeg"
    start, dur = fake_remote.calls[0][:2]
    assert start == 0.0 and abs(dur - (1.5 + bgm.HANDLE_S)) < 1e-6   # runs past the end for crossfades
    gpu = [r for r in costs.take() if r["provider"] == "gpu"]
    assert gpu and gpu[0]["requests"] == 3                           # GPU-seconds, rounded up

    # A new colour re-uses the cut-out: no second GPU run, new preview.
    supa.tables["video_edit_decisions"]["d1"]["background"]["colour"] = "#00FF00"
    bgm.handle_matte(Job(supa))
    assert len(fake_remote.calls) == 1
    m2 = supa.tables["video_edit_decisions"]["d1"]["background"]["matte"]
    assert m2["preview_path"] != m["preview_path"]

    # A new trim needs a new cut-out.
    supa.tables["video_edit_decisions"]["d1"]["src_end_s"] = 2.0
    bgm.handle_matte(Job(supa))
    assert len(fake_remote.calls) == 2


def test_matte_job_records_failure(clips, monkeypatch):
    supa = FakeSupa({"7/p1/a1/proxy.mp4": clips["h264"]})

    def boom(*a):
        raise RuntimeError("GPU unavailable")

    monkeypatch.setattr(bgm, "REMOTE", boom)
    with pytest.raises(RuntimeError):
        bgm.handle_matte(Job(supa))
    m = supa.tables["video_edit_decisions"]["d1"]["background"]["matte"]
    assert m["status"] == "failed" and "GPU unavailable" in m["error"]


def test_matte_job_skips_when_background_removed(clips, fake_remote):
    supa = FakeSupa({"7/p1/a1/proxy.mp4": clips["h264"]})
    fake_remote.supa = supa
    supa.tables["video_edit_decisions"]["d1"]["background"] = {}
    bgm.handle_matte(Job(supa))
    assert fake_remote.calls == [] and not os.environ.get("VIDEO_MATTE_LOCAL")


def test_keep_below_is_cleaned():
    assert bgm.clean({"mode": "blur", "keep_below": 0.6})["keep_below"] == 0.6
    assert bgm.clean({"mode": "blur", "keep_below": "0.99"})["keep_below"] == 0.97
    for bad in (None, "x", 0, 1, 1.5, -0.2, float("nan")):
        assert "keep_below" not in bgm.clean({"mode": "blur", "keep_below": bad})


def test_keep_below_keeps_the_table(shot_and_matte, tmp_path):
    raw, matte = shot_and_matte  # the stand-in cut-out keeps only the left side
    out = bgm.apply(raw, {"mode": "colour", "colour": "#FF0000", "keep_below": 0.6}, matte, 1920, 1080, 2.0,
                    str(tmp_path / "o.mp4"))
    f, orig = frame_rgb(out, 1.0, (480, 270)).astype(int), frame_rgb(raw, 1.0, (480, 270)).astype(int)
    top_right = f[:120, 300:].reshape(-1, 3).mean(0)
    assert top_right[0] > 200 and top_right[1] < 40                   # above the line: replaced
    assert np.abs(f[190:, 300:] - orig[190:, 300:]).mean() < 12        # below the line: kept as it was
    assert np.abs(f[:, :200] - orig[:, :200]).mean() < 12              # the subject still untouched
    diff = lambda r: np.abs(f[r, 300:] - orig[r, 300:]).mean()
    assert diff(220) < diff(162) < diff(100)                           # a soft blend at the line


def test_one_frame_flashes_in_the_cut_out_are_steadied(shot_and_matte, tmp_path):
    raw, _ = shot_and_matte
    # A cut-out where the right half (a pour, say) pops in for single frames.
    w, h, n = 768, 432, 80
    frames = np.zeros((n, h, w), np.uint8)
    frames[:, :, : w // 2] = 255
    for i in range(4, n, 8):  # 3-frame flashes, like a pour the model keeps losing
        frames[i : i + 3, :, w // 2 :] = 255
    gray = tmp_path / "flash.gray"
    gray.write_bytes(frames.tobytes())
    matte = str(tmp_path / "flash.mp4")
    ff("-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{w}x{h}", "-r", "25", "-i", str(gray),
       "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", matte)
    out = bgm.apply(raw, {"mode": "colour", "colour": "#FF0000"}, matte, 1920, 1080, 2.0, str(tmp_path / "o.mp4"))
    reds = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", out, "-vf", "scale=96:54,format=rgb24",
                           "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
    vids = np.frombuffer(reds, np.uint8).reshape(-1, 54, 96, 3)[:, :, 70:, :].astype(int)
    red = (vids[..., 0] > 180) & (vids[..., 1] < 80)
    assert red.mean(axis=(1, 2)).min() > 0.9, "the background never flashes back in"
    assert abs(render._duration(out) - 2.0) < 0.15


def test_cut_out_stays_in_step_with_variable_frame_rate_footage(tmp_path):
    # 30 bright frames in the first second, then dark frames at 10 fps: a clip
    # whose frame rate changes part-way, like phone footage often does.
    vfr = str(tmp_path / "vfr.mp4")
    ff("-f", "lavfi", "-i", "color=c=white:s=320x180:r=30:d=1.3333",
       "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='gte(n,30)',"
              "setpts='if(lt(N,30),N/30,1+(N-30)/10)/TB'",
       "-fps_mode", "passthrough", "-c:v", "libx264", "-pix_fmt", "yuv420p", vfr)

    def brightness(frames):  # stand-in model: bright pixels are "subject"
        return np.where(frames.mean(axis=3) > 128, 255, 0).astype(np.uint8)

    matte = str(tmp_path / "m.mp4")
    bgm.compute_matte(vfr, 0, 1.8, 0, 320, 180, matte, brightness)
    assert abs(render._duration(matte) - 1.8) < 0.15
    # At 1.4 s the footage is dark, so the cut-out must be empty there too.
    assert frame_rgb(matte, 1.4).mean() < 40
    assert frame_rgb(matte, 0.5).mean() > 200



def test_steadying_keeps_the_cut_out_in_time_and_full_length():
    # Frames numbered by brightness: after steadying, frame k must still be
    # frame k (no shift), and none may go missing at either end.
    out = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
         "color=black:s=8x8:r=25:d=0.6,format=gray,geq=lum='N*10'",
         "-vf", bgm.STEADY, "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, check=True).stdout
    firsts = np.frombuffer(out, np.uint8).reshape(-1, 64)[:, 0].astype(int)
    expected = [min(255, max(0, round((v - 80) * 255 / 95))) for v in range(0, 150, 10)]
    assert len(firsts) == 15
    assert np.abs(firsts - np.array(expected)).max() <= 2


def test_steadying_works_on_very_short_shots():
    out = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=white:s=8x8:r=25:d=0.2,format=gray",
         "-vf", bgm.STEADY, "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, check=True).stdout
    assert len(out) == 5 * 64



def test_the_lead_in_is_used_for_steadying_then_dropped(shot_and_matte, tmp_path):
    raw, _ = shot_and_matte
    # 10 frames (0.4 s) of lead-in where the cut-out is empty, then the subject
    # is the left half. With the lead dropped, the shot starts on the subject.
    w, h, n = 768, 432, 70
    frames = np.zeros((n, h, w), np.uint8)
    frames[10:, :, : w // 2] = 255
    gray = tmp_path / "lead.gray"
    gray.write_bytes(frames.tobytes())
    matte = str(tmp_path / "lead.mp4")
    ff("-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{w}x{h}", "-r", "25", "-i", str(gray),
       "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", matte)
    out = bgm.apply(raw, {"mode": "colour", "colour": "#FF0000"}, matte, 1920, 1080, 2.0, str(tmp_path / "o.mp4"),
                    lead=0.4)
    f, orig = frame_rgb(out, 0.0, (480, 270)).astype(int), frame_rgb(raw, 0.0, (480, 270)).astype(int)
    assert np.abs(f[:, :200] - orig[:, :200]).mean() < 12  # first frame: subject kept, not covered
    assert abs(render._duration(out) - 2.0) < 0.15


def test_matte_lead():
    assert bgm.matte_lead(5.0) == bgm.LEAD_S
    assert bgm.matte_lead(0.1) == 0.1
    assert bgm.matte_lead(0) == 0.0
