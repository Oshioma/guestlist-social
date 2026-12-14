"""Gemini adapter: request shape, parsing, retries — against a fake HTTP session."""

import base64
import json

from gl_video.vision import GeminiVision, SegmentFrames


class Resp:
    def __init__(self, status, payload):
        self.status_code = status
        self._p = payload
        self.text = json.dumps(payload)

    def json(self):
        return self._p


class FakeSession:
    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = []

    def post(self, url, json=None, headers=None, timeout=None):
        self.calls.append({"url": url, "json": json, "headers": headers})
        return self.answers.pop(0)


def ok(items):
    return Resp(200, {
        "candidates": [{"content": {"parts": [{"text": json.dumps(items)}]}}],
        "usageMetadata": {"promptTokenCount": 1200, "candidatesTokenCount": 300},
    })


def item(i, **kw):
    base = {"id": i, "description": "Chef plating fish", "subjects": ["chef", "fish"],
            "categories": ["Food & dishes"], "shot_type": "close-up", "interest": 0.8,
            "confidence": 0.9, "people_visible": True, "issues": [], "unusable": False,
            "unusable_reason": ""}
    base.update(kw)
    return base


def frames(i):
    return SegmentFrames(id=i, start_s=0, end_s=3, jpegs=[b"\xff\xd8a", b"\xff\xd8b", b"\xff\xd8c"],
                         quality_note="Good lighting, steady camera, sharp.")


def test_batch_request_and_parse(monkeypatch):
    monkeypatch.setattr("time.sleep", lambda s: None)
    sess = FakeSession([Resp(503, {"error": "busy"}), ok([item("s1"), item("s2", interest=7, shot_type="weird"),
                                                          item("ghost")])])
    v = GeminiVision(api_key="k", model="m", session=sess)
    out = v.describe([frames("s1"), frames("s2")], {"client_name": "Cafe", "pillars": ["Brunch"]})
    assert [d.id for d in out] == ["s1", "s2"]            # unknown id dropped, order kept
    assert out[1].interest == 1.0 and out[1].shot_type == "medium"  # clamped / sanitised
    body = sess.calls[-1]["json"]
    assert sess.calls[-1]["headers"]["x-goog-api-key"] == "k"
    assert body["generationConfig"]["responseMimeType"] == "application/json"
    parts = body["contents"][0]["parts"]
    imgs = [p for p in parts if "inline_data" in p]
    assert len(imgs) == 6 and base64.b64decode(imgs[0]["inline_data"]["data"]) == b"\xff\xd8a"
    assert "Brunch" in parts[0]["text"]                     # client pillars offered as categories
    assert "brief" not in json.dumps(body).lower()          # the vision model never sees the brief
    assert v.usage["input_tokens"] == 1200 and v.usage["requests"] == 1


def test_clip_recheck():
    sess = FakeSession([ok(item("x", confidence=0.95))])
    v = GeminiVision(api_key="k", model="m", session=sess)
    d = v.describe_clip("s9", b"mp4bytes", {"client_name": "Cafe"})
    assert d.id == "s9" and d.confidence == 0.95
    parts = sess.calls[0]["json"]["contents"][0]["parts"]
    assert parts[1]["inline_data"]["mime_type"] == "video/mp4"


def test_retired_model_falls_back_to_the_next(monkeypatch):
    monkeypatch.delenv("GEMINI_MODEL", raising=False)
    gone = Resp(404, {"error": {"code": 404, "message": "This model models/x is no longer available to new users.",
                                "status": "NOT_FOUND"}})
    sess = FakeSession([gone, ok([item("s1")]), ok([item("s2")])])
    v = GeminiVision(api_key="k", session=sess)
    assert v.models[0] == "gemini-3.5-flash"
    assert [d.id for d in v.describe([frames("s1")], {})] == ["s1"]
    assert "gemini-3.5-flash:" in sess.calls[0]["url"] and "gemini-3.5-flash-lite:" in sess.calls[1]["url"]
    assert "temperature" not in sess.calls[1]["json"]["generationConfig"]
    v.describe([frames("s2")], {})
    assert "gemini-3.5-flash-lite:" in sess.calls[2]["url"]          # remembers the one that worked


def test_configured_model_first_and_clear_error_when_none_left(monkeypatch):
    monkeypatch.setenv("GEMINI_MODEL", "gemini-9-pro")
    gone = Resp(404, {"error": {"code": 404, "message": "not found", "status": "NOT_FOUND"}})
    sess = FakeSession([gone, gone, gone])
    v = GeminiVision(api_key="k", session=sess)
    assert v.models == ["gemini-9-pro", "gemini-3.5-flash", "gemini-3.5-flash-lite"]
    try:
        v.describe([frames("s1")], {})
        raise AssertionError("should have failed")
    except RuntimeError as err:
        assert "GEMINI_MODEL" in str(err) and "not found" in str(err)
    assert len(sess.calls) == 3


def _quota(qid):
    return Resp(429, {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED",
                                "message": "You exceeded your current quota, please check your plan and billing details.",
                                "details": [{"violations": [{"quotaId": qid}]}]}})


def test_spent_credit_fails_at_once_with_a_plain_message(monkeypatch):
    from gl_video.vision import GEMINI_OUT_OF_CREDIT, OutOfCredit

    monkeypatch.setattr("time.sleep", lambda s: None)
    sess = FakeSession([_quota("GenerateRequestsPerDayPerProjectPerModel-FreeTier")])
    v = GeminiVision(api_key="k", model="m", session=sess)
    try:
        v.describe([frames("s1")], {})
        raise AssertionError("should have failed")
    except OutOfCredit as err:
        assert str(err) == GEMINI_OUT_OF_CREDIT and "PerDay" in err.detail
    assert len(sess.calls) == 1                     # no pointless retries


def test_per_minute_limit_is_retried(monkeypatch):
    monkeypatch.setattr("time.sleep", lambda s: None)
    sess = FakeSession([_quota("GenerateRequestsPerMinutePerProjectPerModel"), ok([item("s1")])])
    out = GeminiVision(api_key="k", model="m", session=sess).describe([frames("s1")], {})
    assert [d.id for d in out] == ["s1"] and len(sess.calls) == 2


def test_out_of_credit_rules():
    from gl_video.vision import out_of_credit

    assert out_of_credit(429, '{"message": "Quota exceeded", "quotaId": "PerDay"}')
    assert out_of_credit(403, '{"message": "Billing account disabled"}')
    assert not out_of_credit(429, '{"message": "Quota exceeded", "quotaId": "PerMinute"}')
    assert not out_of_credit(503, "quota")
    assert not out_of_credit(403, "permission denied")
