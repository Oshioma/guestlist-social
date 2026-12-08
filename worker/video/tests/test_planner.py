"""Planner rules: whatever the model proposes, the plan only uses real,
eligible footage, respects reuse, fits durations and never pads."""

import json

from gl_video import planner


def seg(i, asset="a1", start=None, dur=5.0, usable=True, shot="close-up"):
    start = i * 6.0 if start is None else start
    return {"id": f"s{i}", "asset_id": asset, "start_s": start, "end_s": start + dur, "usable": usable,
            "description": f"moment {i}", "shot_type": shot, "fixable": ["brighten"] if i == 1 else [],
            "score_technical": 0.8, "score_interest": 0.6}


def match(i, rel=0.8, avoid=False, sim=0.1):
    return {"segment_id": f"s{i}", "score_relevance": rel, "score_brand": 0.7, "score_similarity": sim,
            "matched_must_have": [], "category": "Food", "avoid_hit": avoid}


class ScriptedLLM:
    def __init__(self, reply):
        self.reply = reply
        self.usage = {"requests": 0}
        self.prompt = ""

    def json(self, system, user, schema):
        self.usage["requests"] += 1
        self.prompt = user
        return self.reply


def reel(title, ids, seconds=3.0, target=15):
    return {"title": title, "theme": "Food", "purpose": "p", "target_duration_s": target, "hook_text": "Fresh",
            "cta_text": "", "shots": [{"id": i, "seconds": seconds, "role": "build"} for i in ids]}


def test_candidates_filter_and_rank():
    segs = [seg(0), seg(1), seg(2, usable=False), seg(3), seg(4, dur=0.5), seg(5)]
    m = {s["id"]: match(i) for i, s in enumerate(segs)}
    m["s3"] = match(3, avoid=True)
    m["s5"] = match(5, rel=0.2)
    m["s1"] = match(1, rel=0.95)
    c = planner.candidates(segs, m)
    assert [x["id"] for x in c] == ["s1", "s0"]  # unusable, avoid, too short, weak all out; best first


def test_unknown_ids_dropped_and_no_reuse():
    segs = [seg(i) for i in range(8)]
    m = {s["id"]: match(i) for i, s in enumerate(segs)}
    cands = planner.candidates(segs, m)
    llm = ScriptedLLM({"recommended_count": 2, "reason": "", "notes": "", "reels": [
        reel("A", ["s0", "s1", "s2", "ghost"]),
        reel("B", ["s2", "s3", "s4", "s5"]),  # s2 already used in A
    ]})
    plan, _ = planner.build_plan(llm, {"reel_count": 2, "allow_reuse": False}, {"name": "C"}, {}, None, cands)
    ids_a = [s.segment_id for s in plan.reels[0].shots]
    ids_b = [s.segment_id for s in plan.reels[1].shots]
    assert ids_a == ["s0", "s1", "s2"]
    assert "s2" not in ids_b and ids_b == ["s3", "s4", "s5"]
    assert plan.reels[0].shots[1].enhance == {"brighten": True}
    # Shots stay inside their segments.
    for r in plan.reels:
        for sh in r.shots:
            s = next(x for x in segs if x["id"] == sh.segment_id)
            assert s["start_s"] <= sh.start_s < sh.end_s <= s["end_s"]


def test_reuse_allowed():
    segs = [seg(i) for i in range(4)]
    m = {s["id"]: match(i) for i, s in enumerate(segs)}
    llm = ScriptedLLM({"recommended_count": 2, "reason": "", "notes": "", "reels": [
        reel("A", ["s0", "s1", "s2"]), reel("B", ["s0", "s1", "s3"])]})
    plan, _ = planner.build_plan(llm, {"allow_reuse": True}, {}, {}, None, planner.candidates(segs, m))
    assert len(plan.reels) == 2 and plan.reels[1].shots[0].segment_id == "s0"


def test_fewer_reels_recommended_not_padded():
    segs = [seg(i) for i in range(4)]
    m = {s["id"]: match(i) for i, s in enumerate(segs)}
    llm = ScriptedLLM({"recommended_count": 3, "reason": "", "notes": "", "reels": [
        reel("A", ["s0", "s1", "s2"]), reel("B", ["s3"]), reel("C", ["s0", "s1"])]})
    plan, _ = planner.build_plan(llm, {"reel_count": 5, "allow_reuse": False}, {}, {}, None,
                                 planner.candidates(segs, m))
    assert [r.title for r in plan.reels] == ["A"]
    assert {d["title"] for d in plan.dropped} == {"B", "C"}
    assert plan.requested == 5 and plan.recommended == 1
    assert "1 strong reel" in plan.reason


def test_duration_fitted_to_target():
    segs = [seg(i, dur=6.0) for i in range(10)]
    m = {s["id"]: match(i) for i, s in enumerate(segs)}
    cands = planner.candidates(segs, m)
    # Too long: 10 × 6 s for a 15 s reel → trimmed and weakest middle shots dropped.
    llm = ScriptedLLM({"recommended_count": 1, "reason": "", "notes": "",
                       "reels": [reel("Long", [f"s{i}" for i in range(10)], seconds=6.0)]})
    plan, _ = planner.build_plan(llm, {"reel_duration_s": 15}, {}, {}, None, cands)
    r = plan.reels[0]
    assert r.duration_s <= 15 * 1.08 + 0.01
    assert r.shots[0].segment_id == "s0" and r.shots[-1].segment_id == "s9"  # hook + ending kept
    # Too short: 3 × 1 s for 30 s → extends within the moments, then says it's short.
    llm2 = ScriptedLLM({"recommended_count": 1, "reason": "", "notes": "",
                        "reels": [reel("Short", ["s0", "s1", "s2"], seconds=1.0)]})
    plan2, _ = planner.build_plan(llm2, {"reel_duration_s": 30}, {}, {}, None, cands)
    r2 = plan2.reels[0]
    assert abs(r2.duration_s - 18.0) < 0.01  # used each 6 s moment fully, no padding
    assert r2.notes and "kept short" in r2.notes[0]


def test_prompt_never_lists_ineligible_footage():
    segs = [seg(0), seg(1, usable=False), seg(2), seg(3)]
    m = {s["id"]: match(i) for i, s in enumerate(segs)}
    m["s2"] = match(2, avoid=True)
    llm = ScriptedLLM({"recommended_count": 0, "reason": "thin", "notes": "", "reels": []})
    planner.build_plan(llm, {"reel_count": 2}, {"name": "C"}, {"summary": "x"}, None, planner.candidates(segs, m),
                       instruction="More close-ups")
    listed = {json.loads(line)["id"] for line in llm.prompt.splitlines() if line.startswith("{")}
    assert listed == {"s0", "s3"}
    assert "More close-ups" in llm.prompt and "Requested: 2 reels" in llm.prompt


def test_no_candidates_no_call():
    llm = ScriptedLLM({})
    plan, _ = planner.build_plan(llm, {"reel_count": 3}, {}, {}, None, [])
    assert plan.reels == [] and llm.usage["requests"] == 0 and plan.reason
