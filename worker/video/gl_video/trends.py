"""Weekly trend research: what short-form video formats are working right now.

Runs as a `trends` job (queued weekly by pg_cron, or by "Research now").
Two steps, because web search answers come with citations and structured
JSON output can't be combined with citations:

  1. research  Claude with the web search tool writes plain notes on the
               formats trending on Reels/TikTok/Shorts this month.
  2. structure The notes become style recipes (styles.py) via the usual
               JSON-schema call.

New styles land as DRAFTS (status 'draft', not active): staff approve them in
the Styles library before anyone can pick them. Styles are formats and
structures (story beats, hook patterns, pacing), never copies of a specific
creator's video.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Callable
from datetime import datetime, timezone
from typing import Protocol

from . import costs, styles
from .brand import FONTS
from .captions import STYLES as CAPTION_STYLES
from .look import GRADES, TEXT_STYLES, TRANSITIONS
from .matcher import LLM

log = logging.getLogger("gl_video")

MAX_NEW = 5          # drafts added per run
MAX_RESUMES = 6      # web-search pause_turn resumes per run


class Researcher(Protocol):
    usage: dict

    def notes(self, prompt: str) -> str: ...


class ClaudeResearcher:
    """Claude + web search. Handles pause_turn (the server's search loop
    hitting its iteration limit) by sending the paused turn back."""

    def __init__(self, model: str | None = None):
        import anthropic

        self.client = anthropic.Anthropic()
        self.model = model or os.environ.get("VIDEO_CLAUDE_MODEL", "claude-opus-5-5")
        self.usage = {"requests": 0, "input_tokens": 0, "output_tokens": 0}

    def notes(self, prompt: str) -> str:
        messages: list[dict] = [{"role": "user", "content": prompt}]
        container = None
        resp = None
        for _ in range(MAX_RESUMES + 1):
            kwargs = {"container": container} if container else {}
            resp = self.client.messages.create(
                model=self.model,
                max_tokens=16000,
                system=RESEARCH_SYSTEM,
                tools=[{"type": "web_search_20260318", "name": "web_search"}],
                messages=messages,
                **kwargs,
            )
            self.usage["requests"] += 1
            self.usage["input_tokens"] += resp.usage.input_tokens or 0
            self.usage["output_tokens"] += resp.usage.output_tokens or 0
            costs.record_claude(self.model, resp.usage)
            if getattr(resp, "container", None) is not None:
                container = resp.container.id
            if resp.stop_reason != "pause_turn":
                break
            messages.append({"role": "assistant", "content": resp.content})
        if resp is None or resp.stop_reason == "refusal":
            raise RuntimeError("The AI declined the trend research.")
        text = "\n".join(b.text for b in resp.content if getattr(b, "type", "") == "text").strip()
        if not text:
            raise RuntimeError("The trend research came back empty.")
        return text


RESEARCH_SYSTEM = """You research short-form social video trends for a team of
professional editors who make Instagram Reels, TikToks and YouTube Shorts for
local businesses (cafes, restaurants, opticians, salons, gyms, shops, venues).

Search the web for what is working NOW (this month and last): formats, story
structures, hook patterns, pacing, on-screen text and caption habits. Prefer
recent sources (platform trend reports, creator-economy press, marketing
blogs, TikTok Creative Center write-ups). Ignore dance challenges and
audio-only memes that need a specific sound or person.

Report FORMATS, not individual videos: a format is a reusable structure any
business could film. For each: what it is, why it works now, the beats in
order, how the hook is phrased, pacing, on-screen text, caption habits,
music feel, and which kinds of business it suits. Say when a source dates it."""


STRUCTURE_SYSTEM = """You turn trend research notes into reusable video style
recipes for an AI video editor. Each style must be a format any local
business could film with ordinary footage (no specific creator, person,
song or brand). Skip anything in the notes that isn't like that, and skip
formats that duplicate the existing styles listed.

Fields:
- name: 2-4 words, title case, descriptive (e.g. "POV Discovery").
- description: one sentence for the editor choosing a style.
- why_trending: one or two sentences, from the notes, on why it works now.
- pace: slow | medium | fast; avg_shot_s: typical shot length in seconds.
- beats: 3-6 story beats in order, each {name, goal}; goal says what the
  footage and text do in that beat.
- hook_formula: the opening line pattern, with a filled-in example.
- text_mode: story (a line per beat) | hook_cta (opening + call to action) |
  none.
- caption_style: spoken-word captions, or "off".
- font: on-screen font that fits the format.
- grade, transition, text_style: the look.
- music_mood: a few words.
- post_caption_tone: how the written caption under the post reads;
  hashtags: how many (0-15).
- confidence: 0-1, how well the notes support this being a current trend."""


def _schema() -> dict:
    return {
        "type": "object",
        "properties": {"styles": {"type": "array", "items": {
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "description": {"type": "string"},
                "why_trending": {"type": "string"},
                "pace": {"type": "string", "enum": ["slow", "medium", "fast"]},
                "avg_shot_s": {"type": "number"},
                "beats": {"type": "array", "items": {
                    "type": "object",
                    "properties": {"name": {"type": "string"}, "goal": {"type": "string"}},
                    "required": ["name", "goal"], "additionalProperties": False}},
                "hook_formula": {"type": "string"},
                "text_mode": {"type": "string", "enum": list(styles.TEXT_MODES)},
                "caption_style": {"type": "string", "enum": ["off", *CAPTION_STYLES]},
                "font": {"type": "string", "enum": list(FONTS)},
                "grade": {"type": "string", "enum": list(GRADES)},
                "transition": {"type": "string", "enum": list(TRANSITIONS)},
                "text_style": {"type": "string", "enum": list(TEXT_STYLES)},
                "music_mood": {"type": "string"},
                "post_caption_tone": {"type": "string"},
                "hashtags": {"type": "integer"},
                "confidence": {"type": "number"},
            },
            "required": ["name", "description", "why_trending", "pace", "avg_shot_s", "beats", "hook_formula",
                         "text_mode", "caption_style", "font", "grade", "transition", "text_style", "music_mood",
                         "post_caption_tone", "hashtags", "confidence"],
            "additionalProperties": False}}},
        "required": ["styles"],
        "additionalProperties": False,
    }


def research_prompt(today: str, existing: list[str]) -> str:
    return (f"Today is {today}. Research the short-form video formats trending right now that local "
            f"businesses can use. We already have these styles, so look for others: {', '.join(existing) or 'none'}.")


def to_rows(data: dict, existing: list[str], today: str, limit: int = MAX_NEW) -> list[dict]:
    """Model output → draft video_style_presets rows. Pure; drops weak,
    duplicate or malformed styles."""
    taken = {n.strip().lower() for n in existing}
    rows: list[dict] = []
    for s in data.get("styles", []) if isinstance(data, dict) else []:
        if not isinstance(s, dict):
            continue
        name = styles._s(s.get("name"), 60)
        try:
            conf = float(s.get("confidence", 0))
        except (TypeError, ValueError):
            conf = 0.0
        if not name or name.lower() in taken or conf < 0.5:
            continue
        recipe = styles.recipe({"recipe": {
            "beats": s.get("beats"), "hook_formula": s.get("hook_formula"), "text_mode": s.get("text_mode"),
            "caption_style": s.get("caption_style"), "font": s.get("font"), "music_mood": s.get("music_mood"),
            "post_caption": {"tone": s.get("post_caption_tone"), "hashtags": s.get("hashtags")},
            "why_trending": s.get("why_trending"),
        }})
        if len(recipe["beats"]) < 2:
            continue
        try:
            shot = max(0.6, min(6.0, float(s.get("avg_shot_s") or 2.5)))
        except (TypeError, ValueError):
            shot = 2.5
        taken.add(name.lower())
        rows.append({
            "name": name,
            "description": styles._s(s.get("description"), 240),
            "pace": s.get("pace") if s.get("pace") in ("slow", "medium", "fast") else "medium",
            "avg_shot_s": round(shot, 1),
            "grade": s.get("grade") if s.get("grade") in GRADES else "natural",
            "transition": s.get("transition") if s.get("transition") in TRANSITIONS else "cut",
            "text_style": s.get("text_style") if s.get("text_style") in TEXT_STYLES else "bold_box",
            "recipe": recipe,
            "is_trend": True,
            "active": False,
            "status": "draft",
            "source": "research",
            "researched_at": today,
            "sort_order": 100,
        })
        if len(rows) >= limit:
            break
    return rows


def default_researcher() -> Researcher:
    return ClaudeResearcher()


def default_llm() -> LLM:
    from .matcher import ClaudeLLM

    return ClaudeLLM(effort=os.environ.get("VIDEO_TRENDS_EFFORT", "medium"))


RESEARCHER_FACTORY: Callable[[], Researcher] = default_researcher
LLM_FACTORY: Callable[[], LLM] = default_llm


def handle_trends(job) -> None:
    from .pipeline import ConfigError

    if not os.environ.get("ANTHROPIC_API_KEY") and RESEARCHER_FACTORY is default_researcher:
        raise ConfigError("Trend research isn't set up yet: the Claude key is missing.")
    supa = job.supa
    existing = [p["name"] for p in supa.select_many("video_style_presets", {}, "id,name") if p.get("name")]
    today = datetime.now(timezone.utc).date().isoformat()

    job.progress(10, "Searching for what's trending", force=True)
    researcher = RESEARCHER_FACTORY()
    notes = researcher.notes(research_prompt(today, existing))

    job.progress(70, "Turning trends into styles", force=True)
    llm = LLM_FACTORY()
    data = llm.json(STRUCTURE_SYSTEM, f"Existing styles: {', '.join(existing)}\n\nResearch notes:\n{notes}",
                    _schema())
    rows = to_rows(data, existing, today)
    if rows:
        supa.insert("video_style_presets", rows)
    log.info("trend research: %d new draft styles (%s)", len(rows), ", ".join(r["name"] for r in rows))
    job.progress(100, f"{len(rows)} new style{'s' if len(rows) != 1 else ''} to review", force=True)
