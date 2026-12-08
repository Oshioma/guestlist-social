"""Brief matching logic with a fake LLM: honesty, missing shots, similarity."""

from gl_video import matcher


class FakeLLM:
    def __init__(self, req, scores):
        self.req, self.scores, self.calls = req, scores, []
        self.usage = {"requests": 0}

    def json(self, system, user, schema):
        self.calls.append((system, user))
        self.usage["requests"] += 1
        if "checklist" in system:
            return self.req
        return {"scores": self.scores}


REQ = {
    "summary": "Fresh food made with care",
    "themes": ["Food", "Behind the scenes"],
    "must_haves": [{"id": "x1", "text": "Chef plating a dish"}, {"id": "x2", "text": "Staff serving customers"}],
    "avoid": [{"id": "z", "text": "Empty dining room"}],
    "key_messages": ["fresh"],
}


def seg(i, asset="a1", start=0.0, usable=True, emb=None, tech=0.8):
    return {"id": i, "asset_id": asset, "start_s": start, "end_s": start + 3, "description": f"seg {i}",
            "usable": usable, "unusable_reason": None if usable else "Too dark to see anything",
            "score_technical": tech, "score_interest": 0.5, "embedding": emb or [1.0, 0.0, 0.0]}


def test_parse_brief_normalises_ids():
    llm = FakeLLM(REQ, [])
    req = matcher.parse_brief(llm, {"brief": "food"}, {"name": "Cafe", "avoid_notes": "no empty rooms"})
    assert [m["id"] for m in req["must_haves"]] == ["m1", "m2"]
    assert [a["id"] for a in req["avoid"]] == ["a1"]
    assert "no empty rooms" in llm.calls[0][1]


def test_scores_drop_unknown_ids_and_invalid_refs():
    req = matcher.parse_brief(FakeLLM(REQ, []), {}, {"name": "Cafe"})
    llm = FakeLLM(REQ, [
        {"id": "s1", "relevance": 1.4, "brand": 0.7, "must_have_ids": ["m1", "m9"], "avoid_ids": [],
         "category": "Food", "rationale": "plating"},
        {"id": "invented", "relevance": 1, "brand": 1, "must_have_ids": ["m2"], "avoid_ids": [],
         "category": "Food", "rationale": ""},
    ])
    out = matcher.score_segments(llm, req, {"name": "Cafe"}, [seg("s1")])
    assert set(out) == {"s1"}
    assert out["s1"]["relevance"] == 1.0 and out["s1"]["must_have_ids"] == ["m1"]


def test_report_flags_missing_and_never_fabricates():
    req = matcher.parse_brief(FakeLLM(REQ, []), {}, {"name": "Cafe"})
    segs = [seg("s1"), seg("s2", start=10, emb=[0.0, 1.0, 0.0]), seg("s3", start=20, usable=False),
            seg("s4", asset="a2", emb=[1.0, 0.0, 0.0])]
    scores = {
        "s1": {"relevance": 0.9, "brand": 0.8, "must_have_ids": ["m1"], "avoid_ids": [], "category": "Food", "rationale": ""},
        "s2": {"relevance": 0.6, "brand": 0.5, "must_have_ids": [], "avoid_ids": ["a1"], "category": "Food", "rationale": ""},
        # m2 "matched" only by a weak, irrelevant segment → must still be reported missing
        "s4": {"relevance": 0.3, "brand": 0.5, "must_have_ids": ["m2"], "avoid_ids": [], "category": "Other", "rationale": ""},
    }
    assets = [{"id": "a1", "duration_s": 60, "analysed_at": "x"}, {"id": "a2", "duration_s": 30, "analysed_at": "x"}]
    res = matcher.build_matches("p1", req, segs, scores, assets)
    rows = {r["segment_id"]: r for r in res.rows}
    assert rows["s2"]["avoid_hit"] and rows["s2"]["score_relevance"] == 0.0
    must = {m["id"]: m for m in res.report["must_haves"]}
    assert must["m1"]["found"] == 1 and must["m1"]["segment_ids"] == ["s1"]
    assert must["m2"]["found"] == 0
    assert [m["id"] for m in res.report["missing"]] == ["m2"]
    st = res.report["stats"]
    assert st["segments"] == 4 and st["usable"] == 3 and st["excluded_technical"] == 1
    assert st["excluded_avoid"] == 1 and st["footage_s"] == 90
    assert res.report["excluded_reasons"] == {"Too dark to see anything": 1}
    # s4 is a near-identical look in another file, weaker than s1 → flagged as repetitive.
    assert rows["s4"]["score_similarity"] > 0.99 and rows["s1"]["score_similarity"] == 0.0


def test_similarity_ignores_neighbouring_moments_of_same_take():
    segs = [seg("a", start=0), seg("b", start=3)]
    scores = {k: {"relevance": 0.9 if k == "a" else 0.5, "brand": 0.5, "must_have_ids": [], "avoid_ids": [],
                  "category": "Food", "rationale": ""} for k in ("a", "b")}
    sim = matcher.similarity_scores(segs, scores)
    assert sim["b"] == 0.0
