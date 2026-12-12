"""Rendering: framing maths, subject tracking, real FFmpeg renders, and the
render → export job flow with a fake Supabase (no network)."""

import json
import os
import shutil
import subprocess
import zipfile

import pytest

from gl_video import jobs, render
from gl_video.media import probe


def ff(*args):
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args], check=True)


@pytest.fixture(scope="module")
def clips(tmp_path_factory):
    d = tmp_path_factory.mktemp("clips")
    land = str(d / "land.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=6", "-f", "lavfi",
       "-i", "sine=frequency=440:duration=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", land)
    # Dark scene, one bright moving subject on the right third.
    subj = str(d / "subject.mp4")
    ff("-f", "lavfi", "-i", "color=c=0x101010:size=1920x1080:rate=30:duration=4", "-vf",
       "drawbox=x='1350+40*sin(t*3)':y=420:w=240:h=240:color=white@1:t=fill,"
       "noise=alls=6:allf=t", "-c:v", "libx264", "-pix_fmt", "yuv420p", subj)
    # Phone-style portrait (stored landscape + rotation flag), no audio.
    raw = str(d / "raw.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25:duration=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", raw)
    rot = str(d / "rot.mp4")
    ff("-display_rotation", "90", "-i", raw, "-c", "copy", rot)
    return {"land": land, "subject": subj, "rot": rot}


def test_crop_filter_static_and_pan():
    f = render.crop_filter(1920, 1080, 1080, 1920, {"cx0": 0.5, "cy0": 0.5}, 2.0)
    assert f.startswith("crop=606:1080:657:0,scale=1080:1920")
    # Off to the right edge: clamped inside the frame.
    f = render.crop_filter(1920, 1080, 1080, 1920, {"cx0": 0.99, "cy0": 0.5}, 2.0)
    assert ":1314:0," in f
    # Moving subject → eased pan expression.
    f = render.crop_filter(1920, 1080, 1080, 1920, {"cx0": 0.3, "cy0": 0.5, "cx1": 0.7, "cy1": 0.5}, 2.0)
    assert "cos(PI*min(t/2.000,1))" in f
    # Portrait source into 16:9 → crop height instead.
    f = render.crop_filter(1080, 1920, 1920, 1080, {"cx0": 0.5, "cy0": 0.2}, 2.0)
    assert f.startswith("crop=1080:606:0:81,")


def test_track_subject_finds_off_centre_subject(clips):
    c = render.track_subject(clips["subject"], 0.5, 3.0)
    assert c["cx0"] > 0.6 and c["cx1"] > 0.6, c
    f = render.crop_filter(1920, 1080, 1080, 1920, c, 3.0)
    x = int(f.split(":")[2])
    assert x + 606 >= 1350 + 120  # subject's centre is inside the crop


def test_render_reel_all_formats(clips, tmp_path):
    land = probe(clips["land"])
    rot = probe(clips["rot"])
    assert (rot.width, rot.height) == (720, 1280)
    shots = [
        render.Shot(clips["land"], 1.0, 2.5, land.width, land.height, crop={"cx0": 0.5, "cy0": 0.5},
                    enhance={"stabilise": True, "brighten": True, "sharpen": True}, text="Made with care"),
        render.Shot(clips["rot"], 0.5, 2.0, rot.width, rot.height, has_audio=False),
        render.Shot(clips["land"], 3.0, 4.0, land.width, land.height, text="Book now", text_pos="bottom",
                    audio={"keep": False}),
    ]
    for aspect, (w, h) in render.SIZES.items():
        out = str(tmp_path / f"{aspect.replace(':', 'x')}.mp4")
        dur = render.render_reel(shots, aspect, out)
        p = probe(out)
        assert (p.width, p.height) == (w, h)
        assert p.has_audio and abs(dur - 4.0) < 0.3, dur


def test_render_rejects_empty():
    with pytest.raises(Exception, match="no shots"):
        render.render_reel([], "9:16", "/tmp/x.mp4")


class FakeSupa:
    def __init__(self, clip):
        self.t = {
            "video_projects": {"p1": {"id": "p1", "client_id": 7, "name": "Dec content!", "analysis": {},
                                      "plan": {"requested": 2, "planned": 1, "reason": ""}}},
            "video_reels": {"r1": {"id": "r1", "project_id": "p1", "position": 0, "title": "The food",
                                   "version": 2, "aspect_ratio": "9:16", "status": "queued",
                                   "settings": {"show_text": True, "hook_text": "Fresh", "cta_text": "Book"},
                                   "render_path": "7/p1/reels/r1/v1.mp4", "thumbnail_path": None}},
            "video_edit_decisions": {
                "d1": {"id": "d1", "reel_id": "r1", "position": 0, "asset_id": "a1", "src_start_s": 0.5,
                       "src_end_s": 1.5, "crop": {}, "enhance": {"brighten": True}, "audio": {"keep": True}},
                "d2": {"id": "d2", "reel_id": "r1", "position": 1, "asset_id": "a1", "src_start_s": 3,
                       "src_end_s": 4.2, "crop": {"cx0": 0.3, "cy0": 0.5}, "enhance": {}, "audio": {}},
            },
            "video_assets": {"a1": {"id": "a1", "original_filename": "IMG_1.MOV", "storage_path": "orig.mp4",
                                    "proxy_path": "proxy.mp4", "original_deleted_at": None, "width": 1920,
                                    "height": 1080, "has_audio": True, "metadata": {}, "duration_s": 6}},
            "video_jobs": {},
        }
        self.local = {"orig.mp4": clip, "proxy.mp4": clip}
        self.store, self.removed, self.signed = {}, [], []

    def select_one(self, table, match, columns="*"):
        r = self.t.get(table, {}).get(next(iter(match.values())))
        return dict(r) if r else None

    def select_many(self, table, params, columns="*"):
        rows = list(self.t[table].values())
        for k, v in params.items():
            if k == "order":
                continue
            if v.startswith("eq."):
                rows = [r for r in rows if str(r.get(k)) == v[3:]]
            elif v.startswith("in.("):
                ids = v[4:-1].split(",")
                rows = [r for r in rows if r.get(k) in ids]
        if params.get("order") == "position":
            rows.sort(key=lambda r: r["position"])
        return [dict(r) for r in rows]

    def update(self, table, match, values):
        self.t[table][match["id"]].update(values)

    def signed_url(self, bucket, path, expires_in=0):
        self.signed.append((bucket, path))
        return self.local.get(path) or self.store[path]

    def upload_file(self, bucket, path, local, ct):
        keep = os.path.join(os.path.dirname(self.local["orig.mp4"]), path.replace("/", "_"))
        shutil.copy(local, keep)
        self.store[path] = keep

    def download(self, bucket, path, local):
        shutil.copy(self.store[path], local)

    def remove(self, bucket, paths):
        self.removed += paths


def test_render_then_export_job(clips):
    supa = FakeSupa(clips["land"])
    supa.t["video_jobs"]["j1"] = {"id": "j1"}
    jobs.run_one(supa, {"id": "j1", "kind": "render", "reel_id": "r1", "project_id": "p1",
                        "payload": {"version": 2}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j1"]["status"] == "done", supa.t["video_jobs"]["j1"]
    r = supa.t["video_reels"]["r1"]
    assert r["status"] == "ready" and r["render_path"] == "7/p1/reels/r1/v2.mp4"
    assert r["rendered_version"] == 2 and abs(r["duration_s"] - 2.2) < 0.3
    assert ("video-originals", "orig.mp4") in supa.signed  # rendered from the original
    assert supa.removed == ["7/p1/reels/r1/v1.mp4"]        # previous version tidied up
    assert "cx0" in supa.t["video_edit_decisions"]["d1"]["crop"]  # auto framing saved for editing
    assert supa.t["video_edit_decisions"]["d2"]["crop"] == {"cx0": 0.3, "cy0": 0.5}  # manual kept

    supa.t["video_jobs"]["j2"] = {"id": "j2"}
    jobs.run_one(supa, {"id": "j2", "kind": "export", "project_id": "p1", "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j2"]["status"] == "done", supa.t["video_jobs"]["j2"]
    p = supa.t["video_projects"]["p1"]
    assert p["export_path"] == "7/p1/export/Dec-content.zip"
    with zipfile.ZipFile(supa.store[p["export_path"]]) as z:
        names = z.namelist()
        assert names == ["01 - The-food.mp4", "footage-usage.csv", "project-report.json"]
        usage = z.read("footage-usage.csv").decode()
        assert "IMG_1.MOV" in usage and "brighten" in usage
        assert json.loads(z.read("project-report.json"))["reels"][0]["title"] == "The food"


def test_stale_render_is_discarded(clips):
    supa = FakeSupa(clips["land"])
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "render", "reel_id": "r1", "project_id": "p1",
                        "payload": {"version": 1}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j"]["status"] == "done"
    assert supa.t["video_reels"]["r1"]["status"] == "queued" and not supa.store


def test_deleted_original_falls_back_to_preview(clips):
    supa = FakeSupa(clips["land"])
    supa.t["video_assets"]["a1"]["original_deleted_at"] = "2026-01-01T00:00:00Z"
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "render", "reel_id": "r1", "project_id": "p1",
                        "payload": {"version": 2}, "attempts": 1, "max_attempts": 3})
    r = supa.t["video_reels"]["r1"]
    assert r["status"] == "ready" and r["settings"]["made_from_preview"] == ["IMG_1.MOV"]
    assert ("video-originals", "orig.mp4") not in supa.signed
