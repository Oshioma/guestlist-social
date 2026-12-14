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


class VisionUnavailable(RuntimeError):
    """The provider can't serve requests right now: out of quota (429) or
    down (5xx) even after retries. Another provider can take over."""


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
                    raise VisionUnavailable(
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
            if r.status_code in (429, 500, 502, 503, 504):
                last_err = VisionUnavailable(f"Gemini {r.status_code}: {r.text[:300]}")
                if r.status_code == 429 and "perday" in r.text.lower().replace(" ", ""):
                    break  # the daily quota is spent: waiting seconds won't help
                time.sleep(min(30, 2 ** attempt * 2))
                continue
            if r.status_code >= 400:
                raise RuntimeError(f"Gemini {r.status_code}: {r.text[:500]}")
            data = r.json()
            self.usage["requests"] += 1
            um = data.get("usageMetadata") or {}
            self.usage["input_tokens"] += int(um.get("promptTokenCount") or 0)
            self.usage["output_tokens"] += int(um.get("candidatesTokenCount") or 0)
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


# ── Claude (backup when Gemini is out of quota or down) ───────────────────


def _json_schema(g: dict) -> dict:
    """Gemini's schema dialect (OBJECT/ARRAY/…) → the JSON Schema Claude's
    structured output takes (lower-case types, closed objects)."""
    out: dict = {}
    t = str(g.get("type", "")).lower()
    if t:
        out["type"] = t
    for k in ("enum", "description"):
        if k in g:
            out[k] = g[k]
    if t == "object":
        out["properties"] = {k: _json_schema(v) for k, v in (g.get("properties") or {}).items()}
        out["required"] = list(g.get("required") or out["properties"].keys())
        out["additionalProperties"] = False
    if t == "array" and "items" in g:
        out["items"] = _json_schema(g["items"])
    return out


def _parts_to_claude(parts: list[dict]) -> list[dict]:
    """Gemini request parts (text / inline JPEG) → Claude content blocks.
    Video parts are skipped: Claude reads images, not video."""
    blocks: list[dict] = []
    for p in parts:
        if "text" in p:
            blocks.append({"type": "text", "text": p["text"]})
            continue
        inline = p.get("inline_data") or {}
        if str(inline.get("mime_type", "")).startswith("image/"):
            blocks.append({"type": "image", "source": {
                "type": "base64", "media_type": inline["mime_type"], "data": inline["data"]}})
    return blocks


class ClaudeVision(GeminiVision):
    """Same prompts and answers as GeminiVision, asked of Claude instead.
    Used when Gemini is out of quota; also on its own if there is no Gemini
    key. Short-clip second looks are skipped (Claude reads frames, not video):
    the frame-based description is kept."""

    def __init__(self, model: str | None = None, effort: str | None = None, client=None):
        if client is None:
            import anthropic

            client = anthropic.Anthropic()
        self.client = client
        self.model = model or os.environ.get("VIDEO_CLAUDE_VISION_MODEL") or os.environ.get(
            "VIDEO_CLAUDE_MODEL", "claude-opus-5-5")
        self.models = [self.model]
        self.effort = effort or os.environ.get("VIDEO_CLAUDE_VISION_EFFORT", "low")
        self.usage = {"requests": 0, "input_tokens": 0, "output_tokens": 0}

    def _call(self, parts: list[dict], schema: dict, system: str | None = None) -> list | dict:
        wrapped = _json_schema(schema)
        is_list = wrapped.get("type") == "array"
        if is_list:  # structured output wants an object at the top
            wrapped = {"type": "object", "properties": {"items": wrapped}, "required": ["items"],
                       "additionalProperties": False}
        resp = self.client.messages.create(
            model=self.model,
            max_tokens=16000,
            system=system or SYSTEM,
            messages=[{"role": "user", "content": _parts_to_claude(parts)}],
            output_config={"effort": self.effort, "format": {"type": "json_schema", "schema": wrapped}},
        )
        self.usage["requests"] += 1
        self.usage["input_tokens"] += getattr(resp.usage, "input_tokens", 0) or 0
        self.usage["output_tokens"] += getattr(resp.usage, "output_tokens", 0) or 0
        if resp.stop_reason == "refusal":
            raise RuntimeError("The AI declined to describe this footage.")
        if resp.stop_reason == "max_tokens":
            raise RuntimeError("The AI's footage description was cut off.")
        data = json.loads(next(b.text for b in resp.content if b.type == "text"))
        return data.get("items", []) if is_list else data

    def describe_clip(self, seg_id: str, mp4: bytes, context: dict) -> Description | None:
        return None


# After Gemini says it's out of quota, skip it for a while (per container)
# instead of paying its retries on every request.
GEMINI_REST_S = int(os.environ.get("VIDEO_GEMINI_REST_S", "900"))
_gemini_rest_until = 0.0


class FallbackVision:
    """Gemini first; Claude takes over when Gemini is out of quota or down."""

    def __init__(self, primary, backup_factory):
        self.primary = primary
        self._backup_factory = backup_factory
        self._backup = None
        self.usage = primary.usage

    @property
    def using_backup(self) -> bool:
        return time.time() < _gemini_rest_until

    def backup(self):
        if self._backup is None:
            self._backup = self._backup_factory()
        return self._backup

    def _run(self, name: str, *args):
        global _gemini_rest_until
        if not self.using_backup:
            try:
                return getattr(self.primary, name)(*args)
            except VisionUnavailable as e:
                log.warning("Gemini unavailable (%s); using Claude for footage analysis", str(e)[:120])
                _gemini_rest_until = time.time() + GEMINI_REST_S
        return getattr(self.backup(), name)(*args)

    def describe(self, segs: list[SegmentFrames], context: dict) -> list[Description]:
        return self._run("describe", segs, context)

    def describe_clip(self, seg_id: str, mp4: bytes, context: dict) -> Description | None:
        return self._run("describe_clip", seg_id, mp4, context)

    def orientation(self, jpegs: list[bytes]) -> list[dict]:
        return self._run("orientation", jpegs)
