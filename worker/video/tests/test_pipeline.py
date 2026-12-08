"""analyse + match job handlers end-to-end on a real clip, with fake
Supabase, fake vision and fake LLM (no network)."""

import shutil
import subprocess

import pytest

from gl_video import jobs, pipeline
from gl_video.vision import Description


class FakeSupa:
    def __init__(self):
        self.t = {"video_assets": {}, "video_jobs": {}, "video_segments": {}, "video_projects": {},
                  "video_segment_matches": [], "clients": {7: {"id": 7, "name": "Cafe"}},
                  "video_client_settings": {}, "content_pillars": [], "video_style_presets": {},
                  "video_reels": [], "video_edit_decisions": []}
        self.files, self.uploads = {}, {}

    def select_one(self, table, match, columns="*"):
        key = next(iter(match.values()))
        r = self.t[table].get(key) if isinstance(self.t[table], dict) else None
        return dict(r) if r else None

    def select_many(self, table, params, columns="*"):
        if table == "content_pillars":
            return [{"name": "Brunch"}]
        if table == "video_assets":
            pid = params["project_id"][3:]
            return [dict(a) for a in self.t[table].values() if a.get("project_id") == pid]
        if table == "video_segments":
            ids = params["asset_id"][4:-1].split(",")
            return [dict(s) for s in self.t[table].values() if s["asset_id"] in ids]
        if table == "video_segment_matches":
            return [dict(m) for m in self.t[table]]
        return []

    def update(self, table, match, values):
        self.t[table][match["id"]].update(values)

    def insert(self, table, rows):
        if table in ("video_segment_matches", "video_reels", "video_edit_decisions"):
            self.t[table].extend(rows)
        else:
            for r in rows:
                self.t[table][r["id"]] = dict(r)

    def delete(self, table, params):
        if table in ("video_segment_matches", "video_reels"):
            if table == "video_reels":
                gone = {r["id"] for r in self.t[table]}
                self.t["video_edit_decisions"] = [d for d in self.t["video_edit_decisions"]
                                                  if d["reel_id"] not in gone]
            self.t[table] = []
        else:
            aid = params["asset_id"][3:]
            self.t[table] = {k: v for k, v in self.t[table].items() if v["asset_id"] != aid}

    def download(self, bucket, path, local):
        shutil.copy(self.files[path], local)

    def upload_bytes(self, bucket, path, data, ct):
        self.uploads[path] = data


class FakeVision:
    def __init__(self):
        self.usage = {"requests": 0}
        self.seen = 0
        self.clips = 0

    def describe(self, segs, ctx):
        self.seen += len(segs)
        assert all(len(s.jpegs) == 3 for s in segs)
        return [Description(id=s.id, description="Close-up of a chef plating food.", subjects=["chef"],
                            categories=["Food & dishes"], shot_type="close-up", interest=0.7,
                            confidence=0.3 if i == 0 else 0.9, people_visible=True, issues=[],
                            unusable=False, unusable_reason="") for i, s in enumerate(segs)]

    def describe_clip(self, sid, mp4, ctx):
        assert mp4[4:8] == b"ftyp"
        self.clips += 1
        return Description(id=sid, description="Chef wiping the plate rim.", subjects=["chef"],
                           categories=["Food & dishes"], shot_type="close-up", interest=0.8,
                           confidence=0.9, people_visible=True, issues=[], unusable=False, unusable_reason="")


class FakeLLM:
    def __init__(self):
        self.usage = {"requests": 0}

    def json(self, system, user, schema):
        if "checklist" in system:
            return {"summary": "food", "themes": ["Food"], "key_messages": [],
                    "must_haves": [{"id": "?", "text": "Chef plating"}, {"id": "?", "text": "Cocktails"}],
                    "avoid": []}
        import json as _j
        if "recommended_count" in schema["properties"]:
            ids = [_j.loads(line)["id"] for line in user.splitlines() if line.startswith("{")]
            return {"recommended_count": 1, "reason": "", "notes": "", "reels": [{
                "title": "The food", "theme": "Food", "purpose": "Show the plating", "target_duration_s": 15,
                "hook_text": "Made with care", "cta_text": "Book now",
                "shots": [{"id": i, "seconds": 2.0, "role": "build"} for i in ids] + [
                    {"id": "made-up", "seconds": 2.0, "role": "close"}]}]}
        ids = [_j.loads(line)["id"] for line in user.splitlines()[1:]]
        return {"scores": [{"id": i, "relevance": 0.8, "brand": 0.7, "must_have_ids": ["m1"],
                            "avoid_ids": [], "category": "Food", "rationale": "plating"} for i in ids]}


@pytest.fixture
def clip(tmp_path):
    p = str(tmp_path / "proxy.mp4")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=16",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", p], check=True)
    return p


def test_analyse_then_match(clip, monkeypatch):
    supa = FakeSupa()
    vis = FakeVision()
    monkeypatch.setattr(pipeline, "VISION_FACTORY", lambda: vis)
    monkeypatch.setattr(pipeline, "LLM_FACTORY", lambda: FakeLLM())
    supa.files["7/p1/a1/proxy.mp4"] = clip
    supa.t["video_projects"]["p1"] = {"id": "p1", "client_id": 7, "brief": "food", "brief_version": 1,
                                      "status": "analysing"}
    supa.t["video_assets"]["a1"] = {"id": "a1", "client_id": 7, "project_id": "p1", "duration_s": 16,
                                    "has_audio": False, "proxy_path": "7/p1/a1/proxy.mp4", "metadata": {},
                                    "status": "ready"}
    supa.t["video_jobs"]["j1"] = {"id": "j1"}
    jobs.run_one(supa, {"id": "j1", "kind": "analyse", "asset_id": "a1", "project_id": "p1",
                        "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j1"]["status"] == "done", supa.t["video_jobs"]["j1"]
    segs = list(supa.t["video_segments"].values())
    assert len(segs) >= 2 and vis.seen == len(segs) and vis.clips == 1
    assert all(s["thumbnail_path"] in supa.uploads for s in segs)
    assert all(len(s["embedding"]) == 40 and s["description"].endswith(".") for s in segs)
    assert any("wiping" in s["description"] for s in segs)  # clip re-check replaced the unsure one
    a = supa.t["video_assets"]["a1"]
    assert a["analysed_at"] and a["categories"] == ["Food & dishes"]

    supa.t["video_jobs"]["j2"] = {"id": "j2"}
    jobs.run_one(supa, {"id": "j2", "kind": "match", "project_id": "p1", "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j2"]["status"] == "done", supa.t["video_jobs"]["j2"]
    p = supa.t["video_projects"]["p1"]
    assert p["status"] == "analysed"
    assert [m["text"] for m in p["analysis"]["missing"]] == ["Cocktails"]
    assert p["analysis"]["stats"]["relevant"] == len(segs)
    assert len(supa.t["video_segment_matches"]) == len(segs)
    assert "1 requested shot not found" in p["status_message"]

    monkeypatch.setattr(pipeline, "PLAN_LLM_FACTORY", lambda: FakeLLM())
    supa.t["video_jobs"]["j3"] = {"id": "j3"}
    jobs.run_one(supa, {"id": "j3", "kind": "plan", "project_id": "p1", "attempts": 1, "max_attempts": 3,
                        "payload": {"instruction": "More close-ups"}})
    assert supa.t["video_jobs"]["j3"]["status"] == "done", supa.t["video_jobs"]["j3"]
    p = supa.t["video_projects"]["p1"]
    assert p["status"] == "plan_ready" and p["plan"]["planned"] == 1
    assert p["plan"]["instruction"] == "More close-ups"
    [reel] = supa.t["video_reels"]
    assert reel["title"] == "The food" and reel["settings"]["hook_text"] == "Made with care"
    decisions = supa.t["video_edit_decisions"]
    assert len(decisions) == len(segs)  # the made-up id was dropped
    seg_by = {s["id"]: s for s in segs}
    for d in decisions:
        s = seg_by[d["segment_id"]]
        assert s["start_s"] <= d["src_start_s"] < d["src_end_s"] <= s["end_s"]


def test_stale_match_does_not_overwrite(clip, monkeypatch):
    supa = FakeSupa()
    supa.t["video_projects"]["p1"] = {"id": "p1", "client_id": 7, "brief_version": 1, "status": "analysed",
                                      "analysis": {"keep": True}}

    class BumpingLLM(FakeLLM):
        def json(self, system, user, schema):
            supa.t["video_projects"]["p1"]["brief_version"] = 2  # brief edited mid-run
            return super().json(system, user, schema)

    monkeypatch.setattr(pipeline, "LLM_FACTORY", lambda: BumpingLLM())
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "match", "project_id": "p1", "attempts": 1, "max_attempts": 3})
    assert supa.t["video_projects"]["p1"]["analysis"] == {"keep": True}


def test_missing_key_fails_permanently_with_plain_message(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    supa = FakeSupa()
    supa.t["video_assets"]["a1"] = {"id": "a1", "client_id": 7, "proxy_path": "x", "status": "ready"}
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "analyse", "asset_id": "a1", "attempts": 1, "max_attempts": 3})
    j = supa.t["video_jobs"]["j"]
    assert j["status"] == "failed" and "isn't set up yet" in j["message"]
    assert supa.t["video_assets"]["a1"]["status"] == "ready"  # file itself is fine
