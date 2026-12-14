"""Claude takes over footage analysis when Gemini is out of quota or down."""

import json
from types import SimpleNamespace

import pytest
from test_vision import FakeSession, Resp, frames, item

from gl_video import pipeline, vision
from gl_video.vision import (
    ClaudeVision,
    FallbackVision,
    GeminiVision,
    VisionUnavailable,
)


class FakeMessages:
    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = []

    def create(self, **kw):
        self.calls.append(kw)
        return SimpleNamespace(
            stop_reason="end_turn",
            usage=SimpleNamespace(input_tokens=900, output_tokens=200),
            content=[SimpleNamespace(type="text", text=json.dumps(self.answers.pop(0)))],
        )


def claude(answers):
    msgs = FakeMessages(answers)
    return ClaudeVision(model="claude-test", client=SimpleNamespace(messages=msgs)), msgs


@pytest.fixture(autouse=True)
def fresh_rest(monkeypatch):
    monkeypatch.setattr(vision, "_gemini_rest_until", 0.0)
    monkeypatch.setattr("time.sleep", lambda s: None)


QUOTA = Resp(429, {"error": {"code": 429, "message": "You exceeded your current quota",
                             "details": [{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}})


def test_claude_describes_frames_with_the_same_answers():
    v, msgs = claude([{"items": [item("s1"), item("ghost")]}])
    out = v.describe([frames("s1")], {"client_name": "Cafe", "pillars": ["Brunch"]})
    assert [d.id for d in out] == ["s1"] and out[0].description == "Chef plating fish"
    call = msgs.calls[0]
    assert call["model"] == "claude-test"
    blocks = call["messages"][0]["content"]
    assert sum(b["type"] == "image" for b in blocks) == 3
    assert next(b for b in blocks if b["type"] == "image")["source"]["media_type"] == "image/jpeg"
    schema = call["output_config"]["format"]["schema"]
    assert schema["type"] == "object" and schema["additionalProperties"] is False
    row = schema["properties"]["items"]["items"]
    assert row["properties"]["shot_type"]["enum"] == vision.SHOT_TYPES
    assert row["additionalProperties"] is False and "interest" in row["required"]


def test_claude_orientation_and_no_video_recheck():
    v, msgs = claude([{"items": [{"image": 0, "up": "left", "confidence": 0.9}]}])
    assert v.orientation([b"\xff\xd8x"]) == [{"image": 0, "up": "left", "confidence": 0.9}]
    assert msgs.calls[0]["system"] == vision.ORIENT_SYSTEM
    assert v.describe_clip("s1", b"mp4", {}) is None   # keeps the frame-based description


def test_daily_quota_switches_to_claude_without_waiting_out_retries():
    sess = FakeSession([QUOTA])
    gem = GeminiVision(api_key="k", model="m", session=sess)
    cl, msgs = claude([{"items": [item("s1")]}, {"items": [item("s2")]}])
    v = FallbackVision(gem, lambda: cl)
    assert [d.id for d in v.describe([frames("s1")], {})] == ["s1"]
    assert len(sess.calls) == 1            # a spent daily quota isn't retried
    # Later requests (and later jobs in this container) skip Gemini for a while.
    v2 = FallbackVision(gem, lambda: cl)
    assert [d.id for d in v2.describe([frames("s2")], {})] == ["s2"]
    assert len(sess.calls) == 1 and len(msgs.calls) == 2


def test_busy_gemini_retries_then_falls_back():
    sess = FakeSession([Resp(503, {"error": "busy"})] * 4)
    cl, _ = claude([{"items": [item("s1")]}])
    v = FallbackVision(GeminiVision(api_key="k", model="m", session=sess), lambda: cl)
    assert [d.id for d in v.describe([frames("s1")], {})] == ["s1"]
    assert len(sess.calls) == 4


def test_gemini_working_means_claude_is_never_called():
    sess = FakeSession([Resp(200, {"candidates": [{"content": {"parts": [{"text": json.dumps([item("s1")])}]}}]})])
    v = FallbackVision(GeminiVision(api_key="k", model="m", session=sess), lambda: pytest.fail("Claude used"))
    assert [d.id for d in v.describe([frames("s1")], {})] == ["s1"]


def test_other_gemini_errors_are_not_hidden():
    sess = FakeSession([Resp(400, {"error": "bad request"})])
    v = FallbackVision(GeminiVision(api_key="k", model="m", session=sess), lambda: pytest.fail("Claude used"))
    with pytest.raises(RuntimeError) as err:
        v.describe([frames("s1")], {})
    assert not isinstance(err.value, VisionUnavailable)


def test_default_vision_picks_by_keys(monkeypatch):
    monkeypatch.setattr(vision, "ClaudeVision", lambda: "claude")
    monkeypatch.setattr(pipeline, "ClaudeVision", lambda: "claude")
    monkeypatch.setenv("GEMINI_API_KEY", "g")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    assert isinstance(pipeline.default_vision(), FallbackVision)
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    monkeypatch.delenv("ANTHROPIC_AUTH_TOKEN", raising=False)
    assert isinstance(pipeline.default_vision(), GeminiVision)
    monkeypatch.delenv("GEMINI_API_KEY")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    assert pipeline.default_vision() == "claude"
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    with pytest.raises(pipeline.ConfigError):
        pipeline.default_vision()
