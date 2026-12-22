"""Natural-language reel edits: whatever the model proposes, locked shots
stay exactly, footage is real, trims stay inside their moments."""

import json

import pytest

from gl_video import editor, jobs, pipeline, planner
from gl_video.media import MediaError


def seg(i, asset="a1", dur=6.0, shot="wide"):
    return {"id": f"s{i}", "asset_id": asset, "start_s": i * 10.0, "end_s": i * 10.0 + dur, "usable": True,
            "description": f"moment {i}", "shot_type": shot, "fixable": ["sharpen"] if i == 7 else [],
            "score_technical": 0.8, "score_interest": 0.6}


def match(i, rel=0.8):
    return {"segment_id": f"s{i}", "score_relevance": rel, "score_brand": 0.7, "score_similarity": 0.1,
            "matched_must_have": [], "category": "Food", "avoid_hit": False}


def dec(i, seg_i, start, end, locked=False):
    return {"id": f"d{i}", "reel_id": "r1", "position": i, "segment_id": f"s{seg_i}", "asset_id": "a1",
            "src_start_s": start, "src_end_s": end, "crop": {"cx0": 0.4, "cy0": 0.5}, "audio": {"keep": True},
            "transition": {"type": "cut"}, "enhance": {}, "text_overlay": {"role": "build"}, "locked": locked}


class Scripted:
    def __init__(self, reply):
        self.reply, self.prompt, self.usage = reply, "", {"requests": 0}

    def json(self, system, user, schema):
        self.prompt = user
        self.usage["requests"] += 1
        return self.reply


@pytest.fixture
def setup():
    segs = {s["id"]: s for s in (seg(i) for i in range(10))}
    current = [dec(0, 0, 1.0, 3.0), dec(1, 1, 11.0, 14.0, locked=True), dec(2, 2, 21.0, 23.0)]
    cands = planner.candidates(list(segs.values()), {f"s{i}": match(i) for i in range(10)})
    cands = [c for c in cands if c["id"] not in {"s0", "s1", "s2"}]
    return segs, current, cands


def test_locked_shot_kept_exactly_even_if_model_changes_or_drops_it(setup):
    segs, current, cands = setup
    reel = {"title": "Food", "settings": {"hook_text": "Fresh"}}
    # Model tries to shorten the locked shot (c2) and then drops it.
    for shots in ([{"ref": "c1", "seconds": 1}, {"ref": "c2", "seconds": 1}, {"ref": "c3", "seconds": 1}],
                  [{"ref": "c3", "seconds": 1}, {"ref": "c1", "seconds": 1}]):
        r = editor.edit_reel(Scripted({"shots": shots, "target_duration_s": 0, "hook_text": "Fresh",
                                       "cta_text": "", "summary": "faster"}), reel, current, segs, cands, "faster")
        locked = [x for x in r.rows if x.get("locked")]
        assert len(locked) == 1 and (locked[0]["src_start_s"], locked[0]["src_end_s"]) == (11.0, 14.0)
        assert locked[0]["crop"] == {"cx0": 0.4, "cy0": 0.5}
        assert [x["position"] for x in r.rows] == list(range(len(r.rows)))
    # Dropped → back in its original slot (index 1).
    assert r.rows[1]["id"] == "d1"


def test_retrim_stays_centred_inside_moment(setup):
    segs, current, cands = setup
    reply = {"shots": [{"ref": "c1", "seconds": 5.0}, {"ref": "c3", "seconds": 0.2}], "target_duration_s": 0,
             "hook_text": "", "cta_text": "", "summary": ""}
    r = editor.edit_reel(Scripted(reply), {"settings": {}}, current, segs, cands, "x")
    a = r.rows[0]
    assert a["src_end_s"] - a["src_start_s"] == pytest.approx(5.0)
    assert 0.0 <= a["src_start_s"] and a["src_end_s"] <= 6.0  # inside s0 [0, 6]
    b = r.rows[2]  # c3 → too short → minimum length, still inside s2 [20, 26]
    assert b["src_end_s"] - b["src_start_s"] == pytest.approx(planner.MIN_SHOT_S)
    assert 20.0 <= b["src_start_s"] and b["src_end_s"] <= 26.0


def test_replace_with_real_moment_and_drop_unknown(setup):
    segs, current, cands = setup
    prompt, _, new_refs = editor.build_prompt({"settings": {}}, current, segs, cands, "replace the opening")
    m_for_s7 = next(k for k, c in new_refs.items() if c["id"] == "s7")
    reply = {"shots": [{"ref": m_for_s7, "seconds": 2.5}, {"ref": "made-up", "seconds": 2},
                       {"ref": "c2", "seconds": 3}, {"ref": m_for_s7, "seconds": 2}, {"ref": "c3", "seconds": 2}],
             "target_duration_s": 20, "hook_text": "New hook", "cta_text": "Book", "summary": "Swapped the opener"}
    r = editor.edit_reel(Scripted(reply), {"settings": {}}, current, segs, cands, "replace the opening")
    assert [x.get("segment_id") for x in r.rows] == ["s7", "s1", "s2"]  # unknown + duplicate dropped
    new = r.rows[0]
    assert 70.0 <= new["src_start_s"] < new["src_end_s"] <= 76.0
    assert new["enhance"] == {"sharpen": True} and not new["locked"]
    assert (r.hook_text, r.cta_text, r.target) == ("New hook", "Book", 20)
    # The model only ever saw real refs.
    refs = {json.loads(line)["ref"] for line in prompt.splitlines() if line.startswith("{")}
    assert refs == {"c1", "c2", "c3"} | set(new_refs)


def test_cannot_empty_the_reel(setup):
    segs, current, cands = setup
    unlocked = [dict(d, locked=False) for d in current]
    with pytest.raises(MediaError):
        editor.edit_reel(Scripted({"shots": [], "target_duration_s": 0, "hook_text": "", "cta_text": "",
                                   "summary": ""}), {"settings": {}}, unlocked, segs, cands, "remove all")


class FakeSupa:
    def __init__(self, segs, current):
        self.t = {
            "video_reels": {"r1": {"id": "r1", "project_id": "p1", "title": "Food", "version": 3,
                                   "settings": {"hook_text": "Fresh"}, "target_duration_s": 15},
                            "r2": {"id": "r2", "project_id": "p1", "title": "Other", "version": 1, "settings": {}}},
            "video_projects": {"p1": {"id": "p1", "client_id": 7, "allow_reuse": False, "style_preset_id": "sp1"}},
            "video_style_presets": {"sp1": {"id": "sp1", "name": "Cinematic", "grade": "cinematic",
                                            "transition": "crossfade"}},
            "video_edit_decisions": {d["id"]: dict(d) for d in current},
            "video_assets": {"a1": {"id": "a1", "project_id": "p1", "analysed_at": "x", "archived": False}},
            "video_segments": dict(segs),
            "video_segment_matches": {f"s{i}": {**match(i), "project_id": "p1"} for i in range(10)},
            "video_client_settings": {}, "video_feedback": {}, "video_jobs": {},
        }
        # Reel 2 already uses s8 → not offered without reuse.
        self.t["video_edit_decisions"]["x1"] = {**dec(9, 8, 80, 82), "id": "x1", "reel_id": "r2"}
        self.rpcs = []

    def select_one(self, table, match_, columns="*"):
        r = self.t[table].get(next(iter(match_.values())))
        return dict(r) if r else None

    def select_many(self, table, params, columns="*"):
        rows = list(self.t[table].values())
        for k, v in params.items():
            if k == "order" or not isinstance(v, str):
                continue
            if v.startswith("eq."):
                rows = [r for r in rows if str(r.get(k)) == v[3:]]
            elif v.startswith("in.("):
                rows = [r for r in rows if r.get(k) in v[4:-1].split(",")]
        if params.get("order") == "position":
            rows.sort(key=lambda r: r["position"])
        return [dict(r) for r in rows]

    def update(self, table, m, values):
        self.t[table][m["id"]].update(values)

    def delete(self, table, params):
        rid = params["reel_id"][3:]
        self.t[table] = {k: v for k, v in self.t[table].items() if v["reel_id"] != rid}

    def insert(self, table, rows):
        for i, r in enumerate(rows):
            self.t[table][r.get("id") or f"new{len(self.t[table])}-{i}"] = dict(r)

    def rpc(self, fn, args):
        self.rpcs.append((fn, args))


def test_edit_job_end_to_end(setup, monkeypatch):
    segs, current, _ = setup
    supa = FakeSupa(segs, current)
    bg = {"mode": "colour", "colour": "#FF0000", "matte": {"key": "k", "status": "ready"}}
    supa.t["video_edit_decisions"]["d1"]["background"] = bg
    llm = Scripted(None)

    def reply(system, user, schema):
        llm.prompt = user
        offered = {json.loads(line)["ref"]: json.loads(line) for line in user.splitlines() if line.startswith("{")}
        assert not any(o.get("desc") == "moment 8" for o in offered.values())  # used by reel 2
        m = next(k for k, o in offered.items() if o.get("desc") == "moment 5")
        return {"shots": [{"ref": "c1", "seconds": 1.5}, {"ref": "c2", "seconds": 3}, {"ref": m, "seconds": 2}],
                "target_duration_s": 0, "hook_text": "Fresh", "cta_text": "", "summary": "Faster, new ending",
                "grade": "warm", "transition": "keep"}

    llm.json = reply
    monkeypatch.setattr(pipeline, "PLAN_LLM_FACTORY", lambda: llm)
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "edit", "reel_id": "r1", "project_id": "p1",
                        "payload": {"instruction": "faster, new ending"}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j"]["status"] == "done", supa.t["video_jobs"]["j"]
    rows = sorted((d for d in supa.t["video_edit_decisions"].values() if d["reel_id"] == "r1"),
                  key=lambda d: d["position"])
    assert [d.get("segment_id") for d in rows] == ["s0", "s1", "s5"]
    assert rows[1]["id"] == "d1" and (rows[1]["src_start_s"], rows[1]["src_end_s"]) == (11.0, 14.0)
    assert rows[1]["background"] == bg, "a replaced background survives an AI edit"
    assert rows[2]["background"] == {}
    r = supa.t["video_reels"]["r1"]
    assert r["version"] == 4 and r["status"] == "planned"
    assert r["settings"]["last_edit_summary"] == "Faster, new ending"
    assert "Current look: grade cinematic, joins crossfade." in llm.prompt
    shown = [json.loads(line) for line in llm.prompt.splitlines() if line.startswith('{"ref": "c')]
    assert [bool(x.get("new_background")) for x in shown][:2] == [False, True], "the AI is told which shots have one"
    assert r["settings"]["look"] == {"grade": "warm"}  # transition "keep" → preset's crossfade stays
    assert supa.rpcs == [("video_enqueue_render", {"p_reel": "r1"})]
    assert next(iter(supa.t["video_feedback"].values()))["action"] == "instruction"


def test_look_values_from_the_model_are_validated(setup):
    segs, current, cands = setup
    base = {"shots": [{"ref": "c1", "seconds": 2}], "target_duration_s": 0, "hook_text": "", "cta_text": "",
            "summary": ""}
    r = editor.edit_reel(Scripted({**base, "grade": "keep", "transition": "keep"}), {"settings": {}},
                         current, segs, cands, "x")
    assert (r.grade, r.transition) == (None, None)
    r = editor.edit_reel(Scripted({**base, "grade": "mono", "transition": "dip"}), {"settings": {}},
                         current, segs, cands, "black and white with soft joins")
    assert (r.grade, r.transition) == ("mono", "dip")
    r = editor.edit_reel(Scripted({**base, "grade": "sepia-ish", "transition": "wipe"}), {"settings": {}},
                         current, segs, cands, "x")
    assert (r.grade, r.transition) == (None, None)
