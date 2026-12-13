"""Which way is up: rotation maths, detection (faces, then vision votes),
analysis turning sideways footage upright, the orient job, and rendering a
sideways clip the right way round."""

import subprocess

import cv2
import numpy as np
import pytest
from test_pipeline import FakeSupa, FakeVision

from gl_video import jobs, orient, pipeline, render
from gl_video.media import probe


def ff(*args):
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args], check=True)


def marked(h=40, w=60):
    """Landscape frame, white on the left third (so we can see where it goes)."""
    f = np.zeros((h, w, 3), np.uint8)
    f[:, : w // 3] = 255
    return f


# ── maths ──────────────────────────────────────────────────────────────────


def test_rotate_frame_turns_clockwise():
    f = marked()
    r = orient.rotate_frame(f, 90)
    assert r.shape == (60, 40, 3)
    assert r[:20].mean() == 255 and r[20:].mean() == 0  # left edge is now the top
    assert orient.rotate_frame(f, 270)[40:].mean() == 255  # …or the bottom
    assert orient.rotate_frame(f, 180)[:, 40:].mean() == 255
    assert orient.rotate_frame(f, 0) is f


def test_normalise_and_filters():
    assert [orient.normalise(v) for v in (0, 90, "180", -90, 450, 45, None, "x")] == [0, 90, 180, 270, 90, 0, 0, 0]
    assert orient.ffmpeg_filter(0) == ""
    assert orient.ffmpeg_filter(90) == "transpose=clock"
    assert orient.ffmpeg_filter(270) == "transpose=cclock"
    assert orient.display_size(1920, 1080, 90) == (1080, 1920)
    assert orient.display_size(1920, 1080, 180) == (1920, 1080)


def test_votes_need_a_clear_winner():
    assert orient.from_votes([(90, 0.9), (90, 0.8), (0, 0.3)]) == 90
    assert orient.from_votes([(90, 0.9), (0, 0.9)]) == 0  # split → leave it
    assert orient.from_votes([(90, 1.0)]) == 0  # one frame isn't enough
    assert orient.from_votes([]) == 0


def test_rotate_jpeg_round_trip():
    _, buf = cv2.imencode(".jpg", marked(80, 120))
    img = cv2.imdecode(np.frombuffer(orient.rotate_jpeg(buf.tobytes(), 90), np.uint8), cv2.IMREAD_COLOR)
    assert img.shape[:2] == (120, 80)
    assert orient.rotate_jpeg(b"not a jpeg", 90) == b"not a jpeg"


# ── detection ─────────────────────────────────────────────────────────────


def upright_face_detector(frame):
    """Fake YuNet: 'sees a face' only when the white mark is at the top."""
    h = frame.shape[0]
    return [(0.5, 0.2, 0.1)] if frame[: h // 3].mean() > 200 else []


class VoteVision:
    def __init__(self, up):
        self.up, self.calls = up, 0

    def orientation(self, jpegs):
        self.calls += 1
        return [{"image": i, "up": self.up, "confidence": 0.9} for i in range(len(jpegs))]


def test_faces_settle_it_before_asking_the_model():
    vis = VoteVision("bottom")
    assert orient.detect([marked(), marked()], vis, detect_faces=upright_face_detector) == 90
    assert vis.calls == 0


def test_model_votes_when_no_faces():
    frames = [marked(), marked(), marked()]
    assert orient.detect(frames, VoteVision("left"), detect_faces=lambda f: []) == 90
    assert orient.detect(frames, VoteVision("right"), detect_faces=lambda f: []) == 270
    assert orient.detect(frames, VoteVision("top"), detect_faces=lambda f: []) == 0
    assert orient.detect(frames, VoteVision("sideways?"), detect_faces=lambda f: []) == 0
    assert orient.detect(frames, object()) == 0  # vision without orientation()
    assert orient.detect([], VoteVision("left")) == 0


# ── analysis turns the footage upright ────────────────────────────────────


class SidewaysVision(FakeVision):
    def __init__(self):
        super().__init__()
        self.shapes = []

    def orientation(self, jpegs):
        return [{"image": i, "up": "left", "confidence": 0.9} for i in range(len(jpegs))]

    def describe(self, segs, ctx):
        for s in segs:
            img = cv2.imdecode(np.frombuffer(s.jpegs[0], np.uint8), cv2.IMREAD_COLOR)
            self.shapes.append(img.shape[:2])
        return super().describe(segs, ctx)


@pytest.fixture
def clip(tmp_path):
    p = str(tmp_path / "proxy.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", p)
    return p


def thumb_jpeg(w=160, h=90):
    return cv2.imencode(".jpg", np.zeros((h, w, 3), np.uint8))[1].tobytes()


def test_analyse_turns_sideways_footage_upright(clip, tmp_path, monkeypatch):
    supa = FakeSupa()
    vis = SidewaysVision()
    monkeypatch.setattr(pipeline, "VISION_FACTORY", lambda: vis)
    monkeypatch.setattr(render, "_faces", lambda f: [])
    thumb = tmp_path / "thumb.jpg"
    thumb.write_bytes(thumb_jpeg())
    supa.files["7/p1/a1/proxy.mp4"] = clip
    supa.files["7/p1/a1/thumb.jpg"] = str(thumb)
    supa.t["video_assets"]["a1"] = {"id": "a1", "client_id": 7, "project_id": "p1", "duration_s": 8,
                                    "has_audio": False, "proxy_path": "7/p1/a1/proxy.mp4",
                                    "thumbnail_path": "7/p1/a1/thumb.jpg", "metadata": {}, "status": "ready"}
    supa.t["video_jobs"]["j1"] = {"id": "j1"}
    jobs.run_one(supa, {"id": "j1", "kind": "analyse", "asset_id": "a1", "project_id": "p1",
                        "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j1"]["status"] == "done", supa.t["video_jobs"]["j1"]
    a = supa.t["video_assets"]["a1"]
    assert (a["upright_turn"], a["rotation_source"]) == (90, "auto")
    assert vis.shapes and all(h > w for h, w in vis.shapes)  # the model saw it upright
    seg_thumb = next(s["thumbnail_path"] for s in supa.t["video_segments"].values())
    h, w = cv2.imdecode(np.frombuffer(supa.uploads[seg_thumb], np.uint8), cv2.IMREAD_COLOR).shape[:2]
    assert h > w
    h, w = cv2.imdecode(np.frombuffer(supa.uploads["7/p1/a1/thumb.jpg"], np.uint8), cv2.IMREAD_COLOR).shape[:2]
    assert (w, h) == (90, 160)  # file thumbnail turned too


def test_manual_rotation_is_kept_on_reanalysis(clip, monkeypatch):
    supa = FakeSupa()
    vis = SidewaysVision()  # would say 90
    monkeypatch.setattr(pipeline, "VISION_FACTORY", lambda: vis)
    supa.files["7/p1/a1/proxy.mp4"] = clip
    supa.t["video_assets"]["a1"] = {"id": "a1", "client_id": 7, "project_id": "p1", "duration_s": 8,
                                    "has_audio": False, "proxy_path": "7/p1/a1/proxy.mp4", "metadata": {},
                                    "status": "ready", "upright_turn": 0, "rotation_source": "manual"}
    supa.t["video_jobs"]["j1"] = {"id": "j1"}
    jobs.run_one(supa, {"id": "j1", "kind": "analyse", "asset_id": "a1", "attempts": 1, "max_attempts": 3})
    a = supa.t["video_assets"]["a1"]
    assert (a["upright_turn"], a["rotation_source"]) == (0, "manual")
    assert all(w > h for h, w in vis.shapes)


# ── orient job (Rotate pressed) ───────────────────────────────────────────


class OrientSupa(FakeSupa):
    def __init__(self):
        super().__init__()
        self.t["video_reels"] = {"r1": {"id": "r1", "version": 3}}
        self.t["video_edit_decisions"] = {
            "d1": {"id": "d1", "reel_id": "r1", "asset_id": "a1", "crop": {"cx0": 0.7, "cy0": 0.5, "auto": True}},
            "d2": {"id": "d2", "reel_id": "r1", "asset_id": "a1", "crop": {}},
        }
        self.calls = []

    def select_many(self, table, params, columns="*"):
        if table == "video_edit_decisions":
            aid = params["asset_id"][3:]
            return [dict(d) for d in self.t[table].values() if d["asset_id"] == aid]
        if table == "video_segments":
            aid = params["asset_id"][3:]
            return [dict(s) for s in self.t[table].values() if s["asset_id"] == aid]
        return super().select_many(table, params, columns)

    def rpc(self, fn, args):
        self.calls.append((fn, args))


def test_rotate_pressed_turns_thumbnails_and_remakes_reels(tmp_path):
    supa = OrientSupa()
    for name in ("thumb", "s1"):
        p = tmp_path / f"{name}.jpg"
        p.write_bytes(thumb_jpeg())
        supa.files[f"x/{name}.jpg"] = str(p)
    supa.t["video_assets"]["a1"] = {"id": "a1", "client_id": 7, "thumbnail_path": "x/thumb.jpg",
                                    "upright_turn": 0, "rotation_source": "auto", "proxy_path": "x/proxy.mp4"}
    supa.t["video_segments"]["s1"] = {"id": "s1", "asset_id": "a1", "thumbnail_path": "x/s1.jpg"}
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "orient", "asset_id": "a1", "attempts": 1, "max_attempts": 3,
                        "payload": {"rotation": 270}})
    assert supa.t["video_jobs"]["j"]["status"] == "done", supa.t["video_jobs"]["j"]
    a = supa.t["video_assets"]["a1"]
    assert (a["upright_turn"], a["rotation_source"]) == (270, "manual")
    for path in ("x/thumb.jpg", "x/s1.jpg"):
        h, w = cv2.imdecode(np.frombuffer(supa.uploads[path], np.uint8), cv2.IMREAD_COLOR).shape[:2]
        assert h > w, path
    assert supa.t["video_edit_decisions"]["d1"]["crop"] == {}  # sideways framing dropped
    assert supa.t["video_reels"]["r1"]["version"] == 4
    assert supa.calls == [("video_enqueue_render", {"p_reel": "r1"})]


def test_rotate_to_same_value_changes_nothing():
    supa = OrientSupa()
    supa.t["video_assets"]["a1"] = {"id": "a1", "client_id": 7, "upright_turn": 90, "rotation_source": "auto"}
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "orient", "asset_id": "a1", "attempts": 1, "max_attempts": 3,
                        "payload": {"rotation": 90}})
    assert supa.t["video_assets"]["a1"]["rotation_source"] == "manual"
    assert supa.uploads == {} and supa.calls == []
    assert supa.t["video_reels"]["r1"]["version"] == 3


# ── render ────────────────────────────────────────────────────────────────


def test_render_turns_a_sideways_clip_upright(tmp_path):
    # Landscape file; the "top" of the scene (white) is on the left edge.
    src = str(tmp_path / "side.mp4")
    ff("-f", "lavfi", "-i", "color=c=black:size=1280x720:rate=25:duration=2", "-f", "lavfi",
       "-i", "sine=frequency=440:duration=2", "-vf", "drawbox=x=0:y=0:w=426:h=720:color=white@1:t=fill",
       "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", src)
    w, h = orient.display_size(1280, 720, 90)
    shot = render.Shot(src, 0.2, 1.5, w, h, rotation=90, crop={"cx0": 0.5, "cy0": 0.5})
    out = str(tmp_path / "out.mp4")
    render.render_reel([shot], "9:16", out)
    p = probe(out)
    assert (p.width, p.height) == render.SIZES["9:16"]
    png = str(tmp_path / "f.png")
    ff("-ss", "0.5", "-i", out, "-frames:v", "1", png)
    img = cv2.imread(png, cv2.IMREAD_GRAYSCALE)
    third = img.shape[0] // 3
    assert img[: third - 20].mean() > 180 and img[third + 40:].mean() < 60


def test_track_subject_on_turned_frames(tmp_path):
    src = str(tmp_path / "side.mp4")
    ff("-f", "lavfi", "-i", "color=c=0x101010:size=1280x720:rate=25:duration=2",
       "-vf", "drawbox=x=60:y=300:w=160:h=160:color=white@1:t=fill", "-c:v", "libx264", "-pix_fmt", "yuv420p", src)
    flat = render.track_subject(src, 0.2, 1.5)
    c = render.track_subject(src, 0.2, 1.5, rotation=90)
    assert (flat["rot"], c["rot"]) == (0, 90)
    # Turned clockwise: the left→right axis becomes top→bottom.
    assert abs(c["cy0"] - flat["cx0"]) < 0.03 and abs(c["cx0"] - (1 - flat["cy0"])) < 0.03, (flat, c)


class UprightVision(SidewaysVision):
    def orientation(self, jpegs):
        return [{"image": i, "up": "top", "confidence": 0.9} for i in range(len(jpegs))]


def test_phone_rotation_flag_is_not_a_turn(clip, monkeypatch):
    # `rotation` is the file's own flag, already applied to the preview on
    # ingest: it must not turn the picture again.
    supa = FakeSupa()
    vis = UprightVision()
    monkeypatch.setattr(pipeline, "VISION_FACTORY", lambda: vis)
    monkeypatch.setattr(render, "_faces", lambda f: [])
    supa.files["7/p1/a1/proxy.mp4"] = clip
    supa.t["video_assets"]["a1"] = {"id": "a1", "client_id": 7, "project_id": "p1", "duration_s": 8,
                                    "has_audio": False, "proxy_path": "7/p1/a1/proxy.mp4", "metadata": {},
                                    "status": "ready", "rotation": 90}
    supa.t["video_jobs"]["j1"] = {"id": "j1"}
    jobs.run_one(supa, {"id": "j1", "kind": "analyse", "asset_id": "a1", "attempts": 1, "max_attempts": 3})
    a = supa.t["video_assets"]["a1"]
    assert (a["upright_turn"], a["rotation"]) == (0, 90)
    assert all(w > h for h, w in vis.shapes)
