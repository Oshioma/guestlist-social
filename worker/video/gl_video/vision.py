"""Content recognition: what is happening in each segment.

Provider-swappable: the pipeline only uses the VisionProvider interface.
The default is Gemini (native image + short-video understanding, cheap per
image). Cost control:
  * Only segments that are technically worth describing are sent; frames
    are 3 small JPEGs per segment, batched several segments per request.
  * A segment the model is unsure about (low confidence) gets a second,
    temporal look: a short low-res clip of just that segment.
The model is told to describe only what is visible — it never sees the brief
here, so it can't "find" what the client hoped for.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import time
from dataclasses import dataclass
from typing import Protocol

import requests

from . import costs

log = logging.getLogger("gl_video")

GENERIC_CATEGORIES = [
    "Food & dishes", "Drinks", "Preparation & cooking", "Ingredients & produce",
    "People & customers", "Staff & team", "Venue & atmosphere", "Exterior & location",
    "Product", "Details & close-ups", "Signage & branding", "Events & entertainment", "Other",
]

SHOT_TYPES = ["wide", "medium", "close-up", "extreme close-up"]


@dataclass
class SegmentFrames:
    id: str
    start_s: float
    end_s: float
    jpegs: list[bytes]
    quality_note: str


@dataclass
class Description:
    id: str
    description: str
    subjects: list[str]
    categories: list[str]
    shot_type: str
    interest: float
    confidence: float
    people_visible: bool
    issues: list[str]
    unusable: bool
    unusable_reason: str


class VisionProvider(Protocol):
    def describe(self, segs: list[SegmentFrames], context: dict) -> list[Description]: ...

    def describe_clip(self, seg_id: str, mp4: bytes, context: dict) -> Description | None: ...

    # Optional: [{"up": "top|left|right|bottom", "confidence": 0..1}] per image.
    # def orientation(self, jpegs: list[bytes]) -> list[dict]: ...

    usage: dict


_ITEM_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "id": {"type": "STRING"},
        "description": {"type": "STRING", "description": "One or two sentences, concrete, what is visible and happening."},
        "subjects": {"type": "ARRAY", "items": {"type": "STRING"}},
        "categories": {"type": "ARRAY", "items": {"type": "STRING"}},
        "shot_type": {"type": "STRING", "enum": SHOT_TYPES},
        "interest": {"type": "NUMBER", "description": "0-1 visual interest for social media."},
        "confidence": {"type": "NUMBER", "description": "0-1 confidence in the description."},
        "people_visible": {"type": "BOOLEAN"},
        "issues": {"type": "ARRAY", "items": {"type": "STRING"}},
        "unusable": {"type": "BOOLEAN"},
        "unusable_reason": {"type": "STRING"},
    },
    "required": ["id", "description", "subjects", "categories", "shot_type", "interest",
                 "confidence", "people_visible", "issues", "unusable", "unusable_reason"],
}

SYSTEM = """You are a footage logger for a social media video editor.
For each segment you get frames (start, middle, end) from raw camera footage.
Describe ONLY what is actually visible. Never guess brand names, dish names or
people's identities unless clearly shown (e.g. legible text). If unclear, say
so and lower confidence.
- description: concise, concrete, editor-useful ("Close-up of chef plating
  grilled fish, garnishing with herbs"). Mention action and composition.
- subjects: the main visible things/people/actions (short nouns).
- categories: 1-3 from the provided list; use exact names.
- interest: how visually engaging for a Reel (0 = dull/empty, 1 = striking).
- issues: visible problems (e.g. "subject cut off", "lens flare",
  "pointing at floor", "obstructed", "people's faces blurred").
- unusable: true only if the segment has no usable content at all (lens
  covered, pointing at the floor/sky, pocket shot, black frames)."""


def _num(v, default=0.5) -> float:
    try:
        return max(0.0, min(1.0, float(v)))
    except (TypeError, ValueError):
        return default


def _to_desc(d: dict) -> Description:
    shot = d.get("shot_type") if d.get("shot_type") in SHOT_TYPES else "medium"
    return Description(
        id=str(d.get("id", "")),
        description=str(d.get("description", "")).strip()[:600],
        subjects=[str(x)[:60] for x in (d.get("subjects") or [])][:12],
        categories=[str(x)[:60] for x in (d.get("categories") or [])][:3],
        shot_type=shot,
        interest=_num(d.get("interest")),
        confidence=_num(d.get("confidence")),
        people_visible=bool(d.get("people_visible")),
        issues=[str(x)[:80] for x in (d.get("issues") or [])][:6],
        unusable=bool(d.get("unusable")),
        unusable_reason=str(d.get("unusable_reason") or "")[:200],
    )


ORIENT_SYSTEM = ("You check the orientation of video frames. Judge only which way is up in each image; "
                 "don't describe the content.")


class _ModelGone(Exception):
    """Gemini answered 404: this model name isn't available (any more)."""


GEMINI_OUT_OF_CREDIT = (
    "Gemini (footage analysis) has run out of credit. Add billing or raise the limit "
    "for this API key at aistudio.google.com, then press Retry on the clips."
)


class OutOfCredit(Exception):
    """Gemini's quota or credit is spent. Retrying won't help until billing
    is sorted, so the job fails at once with a plain message."""

    def __init__(self, detail: str = ""):
        super().__init__(GEMINI_OUT_OF_CREDIT)
        self.detail = detail


def out_of_credit(status: int, text: str) -> bool:
    """A 429 (or billing 403) that means "spent", not "slow down". Per-minute
    rate limits clear on their own and are retried instead."""
    t = text.lower().replace(" ", "")
    if status == 403:
        return "billing" in t
    if status != 429:
        return False
    if "perminute" in t and "perday" not in t:
        return False
    return any(k in t for k in ("quota", "billing", "credit", "prepay", "resource_exhausted"))


def _google_message(r) -> str:
    try:
        return str(r.json().get("error", {}).get("message") or r.text)[:300]
    except ValueError:
        return str(r.text)[:300]


def _fmt(t: float) -> str:
    return f"{int(t // 60)}:{t % 60:04.1f}"


# Tried in order. Google retires model names (often first for new accounts),
# so a 404 "model not found" moves on to the next one instead of failing the
# analysis. GEMINI_MODEL (Modal secret), when set, is tried first.
DEFAULT_MODELS = ("gemini-3.5-flash", "gemini-3.5-flash-lite")


class GeminiVision:
    def __init__(self, api_key: str | None = None, model: str | None = None, session: requests.Session | None = None):
        self.key = api_key or os.environ["GEMINI_API_KEY"]
        first = model or os.environ.get("GEMINI_MODEL", "").strip()
        self.models = [first] if first else []
        self.models += [m for m in DEFAULT_MODELS if m not in self.models]
        self.model = self.models[0]
        self.s = session or requests.Session()
        self.usage = {"requests": 0, "input_tokens": 0, "output_tokens": 0}

    def _categories(self, context: dict) -> list[str]:
        pillars = [p for p in context.get("pillars", []) if p]
        return pillars + [c for c in GENERIC_CATEGORIES if c not in pillars]

    def _call(self, parts: list[dict], schema: dict, system: str | None = None) -> list | dict:
        while True:
            try:
                return self._call_model(parts, schema, system or SYSTEM)
            except _ModelGone as gone:
                i = self.models.index(self.model)
                if i + 1 >= len(self.models):
                    raise RuntimeError(
                        f"Gemini doesn't offer any of these models to this account: {', '.join(self.models)}. "
                        "Set GEMINI_MODEL in the guestlist-video Modal secret to a current model name. "
                        f"Google said: {gone}") from None
                log.warning("Gemini model %s unavailable, trying %s", self.model, self.models[i + 1])
                self.model = self.models[i + 1]

    def _call_model(self, parts: list[dict], schema: dict, system: str = "") -> list | dict:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent"
        config: dict = {"responseMimeType": "application/json", "responseSchema": schema}
        if self.model.startswith(("gemini-1", "gemini-2")):
            config["temperature"] = 0.2   # Gemini 3+ is tuned for its default temperature
        body = {
            "systemInstruction": {"parts": [{"text": system or SYSTEM}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": config,
        }
        last_err: Exception | None = None
        for attempt in range(4):
            r = self.s.post(url, json=body, headers={"x-goog-api-key": self.key}, timeout=180)
            if r.status_code == 404:
                raise _ModelGone(_google_message(r))
            if out_of_credit(r.status_code, r.text):
                raise OutOfCredit(r.text[:500])
            if r.status_code in (429, 500, 502, 503, 504):
                last_err = RuntimeError(f"Gemini {r.status_code}: {r.text[:300]}")
                time.sleep(min(30, 2 ** attempt * 2))
                continue
            if r.status_code >= 400:
                raise RuntimeError(f"Gemini {r.status_code}: {r.text[:500]}")
            data = r.json()
            self.usage["requests"] += 1
            um = data.get("usageMetadata") or {}
            self.usage["input_tokens"] += int(um.get("promptTokenCount") or 0)
            self.usage["output_tokens"] += int(um.get("candidatesTokenCount") or 0)
            costs.record("gemini", self.model, input_tokens=int(um.get("promptTokenCount") or 0),
                         output_tokens=int(um.get("candidatesTokenCount") or 0) + int(um.get("thoughtsTokenCount") or 0),
                         cache_read_tokens=int(um.get("cachedContentTokenCount") or 0))
            cands = data.get("candidates") or []
            if not cands:
                raise RuntimeError(f"Gemini returned no answer: {json.dumps(data)[:300]}")
            text = "".join(p.get("text", "") for p in cands[0].get("content", {}).get("parts", []))
            return json.loads(text)
        raise last_err or RuntimeError("Gemini failed")

    def describe(self, segs: list[SegmentFrames], context: dict) -> list[Description]:
        cats = self._categories(context)
        parts: list[dict] = [{"text": (
            f"Client: {context.get('client_name', 'unknown')}.\n"
            f"Allowed categories: {json.dumps(cats)}\n"
            f"Describe each of the {len(segs)} segments below. Return one item per segment id."
        )}]
        for s in segs:
            parts.append({"text": f"Segment id={s.id} ({_fmt(s.start_s)}-{_fmt(s.end_s)}). Technical: {s.quality_note}"})
            for j in s.jpegs:
                parts.append({"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(j).decode()}})
        out = self._call(parts, {"type": "ARRAY", "items": _ITEM_SCHEMA})
        by_id = {}
        for d in out if isinstance(out, list) else []:
            desc = _to_desc(d)
            if desc.id:
                by_id[desc.id] = desc
        return [by_id[s.id] for s in segs if s.id in by_id]

    def orientation(self, jpegs: list[bytes]) -> list[dict]:
        """Which edge of each image is the real top. For clips filmed with
        the camera on its side (no rotation flag in the file)."""
        parts: list[dict] = [{"text": (
            f"These {len(jpegs)} images are frames from one video file. Some cameras record sideways when "
            "held vertically. For each image, say which edge of the image is the real-world TOP: look at "
            "people's heads, the floor and ceiling, the sky, gravity, furniture, and the direction of any text. "
            "Answer 'top' if the image is already upright. Use low confidence when you can't tell."
        )}]
        for i, j in enumerate(jpegs):
            parts.append({"text": f"Image {i}:"})
            parts.append({"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(j).decode()}})
        schema = {"type": "ARRAY", "items": {"type": "OBJECT", "properties": {
            "image": {"type": "INTEGER"},
            "up": {"type": "STRING", "enum": ["top", "left", "right", "bottom"]},
            "confidence": {"type": "NUMBER"},
        }, "required": ["image", "up", "confidence"]}}
        out = self._call(parts, schema, system=ORIENT_SYSTEM)
        return [d for d in out if isinstance(d, dict)] if isinstance(out, list) else []

    def describe_clip(self, seg_id: str, mp4: bytes, context: dict) -> Description | None:
        cats = self._categories(context)
        parts = [
            {"text": (f"Client: {context.get('client_name', 'unknown')}.\nAllowed categories: {json.dumps(cats)}\n"
                      f"This short clip is segment id={seg_id}. Watch it and describe what happens.")},
            {"inline_data": {"mime_type": "video/mp4", "data": base64.b64encode(mp4).decode()}},
        ]
        out = self._call(parts, _ITEM_SCHEMA)
        if not isinstance(out, dict):
            return None
        d = _to_desc(out)
        d.id = seg_id
        return d
