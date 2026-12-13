"""Style recipes: a style is more than a look. It's the whole shape of a reel.

A style preset (video_style_presets) carries its look (grade, transitions,
text style, pace) in columns, and the rest of the recipe in `recipe` (jsonb):

  beats          the story, in order: [{"name": "Hook", "goal": "..."}, ...]
  hook_formula   how the opening line is written, e.g. "POV: you ..."
  text_mode      on-screen text: none | hook_cta (opening line + call to
                 action) | story (a short line on every beat)
  caption_style  spoken-word captions: one of captions.STYLES, or null (off)
  font           on-screen text font: one of brand.FONTS, or null (brand/default)
  music_mood     what the music should feel like (shown to staff; guides picks)
  post_caption   the written caption under the post: {"tone": "...", "hashtags": 0-15}
  why_trending   one or two sentences for staff (research styles)

Everything here is pure: normalise whatever is stored (staff edits, model
output) into something safe to use, and turn it into prompt lines.
"""

from __future__ import annotations

from .brand import FONTS
from .captions import STYLES as CAPTION_STYLES

TEXT_MODES = ("none", "hook_cta", "story")
MAX_BEATS = 7


def _s(v: object, limit: int) -> str:
    return " ".join(str(v or "").split())[:limit]


def recipe(preset: dict | None) -> dict:
    """The preset's recipe, normalised. Never raises."""
    raw = (preset or {}).get("recipe")
    r = raw if isinstance(raw, dict) else {}
    beats = []
    for b in r.get("beats") if isinstance(r.get("beats"), list) else []:
        if isinstance(b, dict) and _s(b.get("name"), 40):
            beats.append({"name": _s(b.get("name"), 40), "goal": _s(b.get("goal"), 200)})
        elif isinstance(b, str) and _s(b, 40):
            beats.append({"name": _s(b, 40), "goal": ""})
    pc = r.get("post_caption") if isinstance(r.get("post_caption"), dict) else {}
    try:
        tags = max(0, min(15, int(pc.get("hashtags", 5))))
    except (TypeError, ValueError):
        tags = 5
    mode = r.get("text_mode")
    return {
        "beats": beats[:MAX_BEATS],
        "hook_formula": _s(r.get("hook_formula"), 200),
        "text_mode": mode if mode in TEXT_MODES else ("story" if beats else "hook_cta"),
        "caption_style": r.get("caption_style") if r.get("caption_style") in CAPTION_STYLES else None,
        "font": r.get("font") if r.get("font") in FONTS else None,
        "music_mood": _s(r.get("music_mood"), 120),
        "post_caption": {"tone": _s(pc.get("tone"), 200), "hashtags": tags},
        "why_trending": _s(r.get("why_trending"), 400),
    }


def has_recipe(preset: dict | None) -> bool:
    r = (preset or {}).get("recipe")
    return isinstance(r, dict) and bool(r)


def prompt_lines(preset: dict | None) -> list[str]:
    """How to write a reel in this style, for the planner and the editor."""
    if not preset:
        return ["Style: let AI choose what suits the brief."]
    lines = [f"Style: {preset.get('name')}: {preset.get('description') or ''}".strip(),
             f"Pace {preset.get('pace', 'medium')}, average shot ~{preset.get('avg_shot_s', 2.5)}s."]
    if not has_recipe(preset):
        return lines
    r = recipe(preset)
    if r["beats"]:
        lines.append("Story beats, in order (give every shot the beat it serves; a beat may span several shots):")
        lines += [f"  {i + 1}. {b['name']}: {b['goal']}".rstrip(": ") for i, b in enumerate(r["beats"])]
    if r["hook_formula"]:
        lines.append(f"Hook formula for the opening line: {r['hook_formula']}")
    lines.append({
        "none": "On-screen text: none. Leave every shot's text empty and hook_text/cta_text empty.",
        "hook_cta": "On-screen text: only the opening hook line and the closing call to action; leave other shots' text empty.",
        "story": ("On-screen text: tell the story in short lines, one per beat (max 7 words each), on the "
                  "first shot of each beat; other shots empty. The first line is the hook."),
    }[r["text_mode"]])
    tone = r["post_caption"]["tone"]
    lines.append(f"Post caption: {tone or 'match the style'}; {r['post_caption']['hashtags']} hashtags.")
    if r["music_mood"]:
        lines.append(f"Music mood: {r['music_mood']}.")
    return lines


def text_mode(preset: dict | None) -> str:
    """'hook_cta' for presets without a recipe, so old projects keep working."""
    return recipe(preset)["text_mode"] if has_recipe(preset) else "hook_cta"


def clean_hashtags(tags: object, limit: int = 15) -> list[str]:
    """['#Eyewear', ...]: one word each, de-duplicated, '#'-prefixed. Pure."""
    out: list[str] = []
    seen: set[str] = set()
    for t in tags if isinstance(tags, list) else []:
        word = "".join(ch for ch in str(t) if ch.isalnum() or ch == "_")
        if word and word.lower() not in seen:
            seen.add(word.lower())
            out.append(f"#{word[:40]}")
    return out[:limit]
