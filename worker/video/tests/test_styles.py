"""Trend styles: recipes are normalised safely, research turns notes into
draft styles (never live ones), the planner writes the style's words, the
render shows them, and switching a reel's style rebuilds it."""

import json

import test_editor as te
from test_editor import FakeSupa as EditSupa
from test_editor import Scripted
from test_planner import ScriptedLLM
from test_planner import match as pmatch
from test_planner import seg as pseg

from gl_video import jobs, pipeline, planner, produce, styles, trends

POV = {"id": "st1", "name": "POV Discovery", "description": "First-person reveal", "pace": "fast", "avg_shot_s": 1.6,
       "grade": "warm", "transition": "cut", "recipe": {
           "beats": [{"name": "POV hook", "goal": "Put the viewer in the scene"},
                     {"name": "Details", "goal": "Close-ups"}, {"name": "Invite", "goal": "Come and see"}],
           "hook_formula": "POV: you just found [x]", "text_mode": "story", "caption_style": "karaoke",
           "font": "anton", "music_mood": "upbeat", "post_caption": {"tone": "friendly", "hashtags": 3}}}


# ── recipes ───────────────────────────────────────────────────────────────


def test_recipe_normalises_anything():
    r = styles.recipe({"recipe": {"beats": ["Hook", {"name": "  Build  ", "goal": "x" * 500}, {"goal": "no name"}, 3],
                                  "text_mode": "shouting", "caption_style": "comic", "font": "Comic Sans",
                                  "post_caption": {"hashtags": 99}}})
    assert [b["name"] for b in r["beats"]] == ["Hook", "Build"] and len(r["beats"][1]["goal"]) == 200
    assert r["text_mode"] == "story"  # has beats → story by default
    assert (r["caption_style"], r["font"], r["post_caption"]["hashtags"]) == (None, None, 15)
    assert styles.recipe(None)["text_mode"] == "hook_cta"
    assert styles.recipe({"recipe": "not a dict"})["beats"] == []


def test_old_presets_keep_old_behaviour():
    old = {"name": "Fast & energetic", "pace": "fast", "avg_shot_s": 1.2, "recipe": {}}
    assert not styles.has_recipe(old) and styles.text_mode(old) == "hook_cta"
    assert styles.prompt_lines(old) == ["Style: Fast & energetic:", "Pace fast, average shot ~1.2s."]
    lines = "\n".join(styles.prompt_lines(POV))
    assert "1. POV hook: Put the viewer in the scene" in lines
    assert "Hook formula for the opening line: POV: you just found [x]" in lines
    assert "one per beat" in lines and "3 hashtags" in lines


def test_clean_hashtags():
    assert styles.clean_hashtags(["#Eye wear", "eyewear", "glasses!", "", 5, "#glasses"]) == \
        ["#Eyewear", "#glasses", "#5"]


# ── research ──────────────────────────────────────────────────────────────


def good_style(name="Mini Vlog", conf=0.8, beats=3):
    return {"name": name, "description": "A short vlog", "why_trending": "Authentic", "pace": "medium",
            "avg_shot_s": 9, "beats": [{"name": f"B{i}", "goal": "g"} for i in range(beats)],
            "hook_formula": "Come with me to [x]", "text_mode": "story", "caption_style": "off", "font": "poppins",
            "grade": "warm", "transition": "cut", "text_style": "clean", "music_mood": "easy",
            "post_caption_tone": "chatty", "hashtags": 4, "confidence": conf}


def test_to_rows_only_adds_safe_drafts():
    data = {"styles": [good_style(), good_style("pov discovery"), good_style("Weak", conf=0.3),
                       good_style("Thin", beats=1), good_style("Mini Vlog"), "junk"]}
    rows = trends.to_rows(data, ["POV Discovery"], "2026-12-14")
    assert [r["name"] for r in rows] == ["Mini Vlog"]
    r = rows[0]
    assert (r["status"], r["active"], r["source"], r["is_trend"]) == ("draft", False, "research", True)
    assert r["avg_shot_s"] == 6.0 and r["recipe"]["caption_style"] is None and r["recipe"]["font"] == "poppins"
    assert r["recipe"]["post_caption"] == {"tone": "chatty", "hashtags": 4}


class FakeResearcher:
    def __init__(self):
        self.usage = {"requests": 1}
        self.prompt = ""

    def notes(self, prompt):
        self.prompt = prompt
        return "Notes: mini vlogs are big this month."


class TrendSupa:
    def __init__(self):
        self.presets = [{"id": "p1", "name": "POV Discovery"}]
        self.inserted = []
        self.t = {"video_jobs": {"j": {"id": "j"}}}

    def select_many(self, table, params, columns="*"):
        assert table == "video_style_presets"
        return list(self.presets)

    def insert(self, table, rows):
        if table != "video_usage":  # usage rows are checked in test_costs
            self.inserted += rows

    def update(self, table, m, values):
        self.t[table][m["id"]].update(values)


def test_trends_job_adds_drafts(monkeypatch):
    supa, res = TrendSupa(), FakeResearcher()
    llm = ScriptedLLM({"styles": [good_style()]})
    monkeypatch.setattr(trends, "RESEARCHER_FACTORY", lambda: res)
    monkeypatch.setattr(trends, "LLM_FACTORY", lambda: llm)
    jobs.run_one(supa, {"id": "j", "kind": "trends", "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j"]["status"] == "done", supa.t["video_jobs"]["j"]
    assert "POV Discovery" in res.prompt and "mini vlogs are big" in llm.prompt
    assert [r["name"] for r in supa.inserted] == ["Mini Vlog"] and supa.inserted[0]["status"] == "draft"


def test_trends_job_without_key_fails_plainly(monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    supa = TrendSupa()
    jobs.run_one(supa, {"id": "j", "kind": "trends", "attempts": 1, "max_attempts": 3})
    j = supa.t["video_jobs"]["j"]
    assert j["status"] == "failed" and "isn't set up yet" in j["message"]


# ── planning to the style ─────────────────────────────────────────────────


def test_planner_writes_the_style_words():
    segs = [pseg(i) for i in range(5)]
    cands = planner.candidates(segs, {s["id"]: pmatch(i) for i, s in enumerate(segs)})
    llm = ScriptedLLM({"recommended_count": 1, "reason": "", "notes": "", "reels": [{
        "title": "Find", "theme": "t", "purpose": "p", "target_duration_s": 15, "hook_text": "POV: you found it",
        "cta_text": "Visit today", "post_caption": "Your new favourite spot. Come say hi!",
        "hashtags": ["#local", "coffee", "brunch", "extra"],
        "shots": [{"id": f"s{i}", "seconds": 3, "role": "build", "beat": "Details", "text": f"Line {i}"}
                  for i in range(4)]}]})
    plan, _ = planner.build_plan(llm, {"aspect_ratio": "9:16"}, {"name": "Cafe"}, {}, POV, cands)
    [r] = plan.reels
    assert "Story beats, in order" in llm.prompt and "POV: you just found [x]" in llm.prompt
    assert r.post_caption.startswith("Your new favourite") and r.hashtags == ["#local", "#coffee", "#brunch"]
    assert [s.text for s in r.shots][:2] == ["Line 0", "Line 1"] and r.shots[0].beat == "Details"


# ── render: the style's text, captions and font ───────────────────────────


def test_captions_follow_the_style_unless_the_reel_chose():
    rec = styles.recipe(POV)
    assert produce._captions_for({"captions": False}, {}, rec) == (True, "karaoke")
    assert produce._captions_for({"captions": False}, {"captions": {"enabled": False}}, rec) == (False, "karaoke")
    assert produce._captions_for({"captions": False, "caption_style": "boxed"}, {}, None) == (False, "boxed")


def test_reel_style_overrides_project_style():
    class S:
        def select_one(self, table, m):
            return {"st1": POV, "ai": {"id": "ai", "name": "Let AI choose"}}.get(m["id"])

    assert produce.style_for(S(), {"style_preset_id": "ai"}, {}) is None
    assert produce.style_for(S(), {"style_preset_id": "ai"}, {"style_id": "st1"})["name"] == "POV Discovery"
    assert produce.style_for(S(), {}, {}) is None


# ── switching one reel's style ────────────────────────────────────────────


def test_restyle_reel(monkeypatch):
    segs = {s["id"]: s for s in (te.seg(i) for i in range(10))}
    current = [te.dec(0, 0, 1.0, 3.0), te.dec(1, 1, 11.0, 14.0, locked=True), te.dec(2, 2, 21.0, 23.0)]
    supa = EditSupa(segs, current)
    supa.t["video_style_presets"]["st1"] = POV
    supa.t["video_reels"]["r1"]["settings"]["look"] = {"grade": "mono"}
    llm = Scripted(None)

    def reply(system, user, schema):
        llm.prompt = user
        return {"shots": [{"ref": "c1", "seconds": 2, "text": "POV: you found it"},
                          {"ref": "c2", "seconds": 2, "text": "Look closer"}],
                "target_duration_s": 0, "hook_text": "POV: you found it", "cta_text": "Visit today",
                "post_caption": "New favourite.", "hashtags": ["cafe"], "summary": "Restyled",
                "grade": "keep", "transition": "keep"}

    llm.json = reply
    monkeypatch.setattr(pipeline, "PLAN_LLM_FACTORY", lambda: llm)
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "edit", "reel_id": "r1", "project_id": "p1",
                        "payload": {"style_id": "st1"}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j"]["status"] == "done", supa.t["video_jobs"]["j"]
    assert 'Restyle this reel as "POV Discovery"' in llm.prompt and "Story beats, in order" in llm.prompt
    s = supa.t["video_reels"]["r1"]["settings"]
    assert (s["style_id"], s["text_mode"], s["show_text"]) == ("st1", "story", True)
    assert "look" not in s  # old tweaks dropped; the new style's look applies
    assert (s["post_caption"], s["hashtags"]) == ("New favourite.", ["#cafe"])
    rows = sorted((d for d in supa.t["video_edit_decisions"].values() if d["reel_id"] == "r1"),
                  key=lambda d: d["position"])
    assert rows[0]["text_overlay"]["text"] == "POV: you found it"
    assert rows[1]["locked"] and "text" not in rows[1]["text_overlay"]  # approved shots stay exactly as they were
    assert json.dumps(supa.rpcs) == json.dumps([["video_enqueue_render", {"p_reel": "r1"}]])


def test_shot_text_placement():
    from gl_video.produce import shot_text

    # Hook-and-CTA reel: opening line on the first shot, CTA at the bottom of the last.
    assert shot_text(0, 3, "", "Open", "Book now") == ("Open", "top")
    assert shot_text(1, 3, "", "Open", "Book now") == (None, "top")
    assert shot_text(2, 3, "", "Open", "Book now") == ("Book now", "bottom")
    # Story reel: each shot's own line; an edited closing line stays at the bottom.
    assert shot_text(1, 3, " Middle ", "Open", "Book now") == ("Middle", "top")
    assert shot_text(2, 3, "Book now", "Open", "Book now") == ("Book now", "bottom")
    assert shot_text(2, 3, "Another beat", "Open", "Book now") == ("Another beat", "top")
    # A cleared line shows nothing once the opening/closing lines match it.
    assert shot_text(0, 3, "", "", "") == (None, "top")
    # One-shot reel keeps its line at the top.
    assert shot_text(0, 1, "Only", "Only", "Only") == ("Only", "top")
