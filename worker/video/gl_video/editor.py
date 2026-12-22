"""Natural-language reel edits ("make it faster", "replace the opening
shot", "more close-ups", "keep the chef").

Claude proposes a new shot list for ONE reel from: the current shots, the
other usable moments, and the instruction. The rules are then enforced here,
whatever the model said:
  * locked (approved) shots stay exactly as they are, in their place
  * only real footage: current shots or eligible moments (unknown refs dropped)
  * no footage from the project's other reels unless reuse is allowed
  * every shot trimmed inside its moment; at least one shot always remains
Kept shots keep their framing, sound and fixes, so nothing approved is rebuilt.
"""

from __future__ import annotations

import json
from dataclasses import dataclass

from . import planner, styles
from .look import GRADES, TRANSITIONS, Look
from .matcher import LLM
from .media import MediaError

SCHEMA = {
    "type": "object",
    "properties": {
        "shots": {"type": "array", "items": {
            "type": "object",
            "properties": {"ref": {"type": "string"}, "seconds": {"type": "number"}, "text": {"type": "string"}},
            "required": ["ref", "seconds", "text"], "additionalProperties": False}},
        "target_duration_s": {"type": "integer"},
        "hook_text": {"type": "string"},
        "cta_text": {"type": "string"},
        "post_caption": {"type": "string"},
        "hashtags": {"type": "array", "items": {"type": "string"}},
        "summary": {"type": "string"},
        "grade": {"type": "string", "enum": ["keep", *GRADES]},
        "transition": {"type": "string", "enum": ["keep", *TRANSITIONS]},
    },
    "required": ["shots", "target_duration_s", "hook_text", "cta_text", "post_caption", "hashtags", "summary",
                 "grade", "transition"],
    "additionalProperties": False,
}

SYSTEM = """You are a social media video editor revising ONE reel on request.
You get the reel's current shots in order (refs c1, c2, ...) and other usable
footage moments (refs m1, m2, ...), all as text descriptions with their
length in seconds.

Return the complete new shot list in order. Change only what the request
needs; keep everything else as it is.
- Shots marked "locked": true are approved. Keep them, unchanged, in place.
- You can't change a shot's background. Shots with "new_background": true
  have had theirs removed or replaced by hand. If the request is about a
  background (a flicker, a gap, the wrong picture), keep that shot as it is
  and say in the summary to use that shot's Background button. Never remove
  or replace a shot just because of its background.
- "seconds" is how long to use each moment (at most its "max").
- Faster pace = shorter shots and/or more of them; slower = fewer, longer.
- To replace a shot, use an m-ref whose description fits the request. Never
  claim footage shows something its description doesn't; if nothing fits,
  keep the original and say so in the summary.
- target_duration_s: the new overall length if the request changes it, else 0.
- hook_text / cta_text: the on-screen opening line and closing call to
  action. Repeat the current ones unless the request asks to change them.
- Each shot's "text" is its on-screen line (max 7 words, may be empty).
  Repeat a kept shot's current text unless the request or the style needs
  new words. post_caption / hashtags: the written caption under the post
  (no hashtags in it) and its hashtags (words without '#'); repeat the
  current ones unless the request or the style needs new ones.
- When a style is given, follow it: its story beats, hook formula and
  on-screen text rule. Never promise offers, prices or claims the reel's
  purpose doesn't make.
- grade / transition: the reel's colour look and how shots join. "keep"
  unless the request is about colour, mood of the picture or transitions
  (e.g. "warmer" -> warm, "black and white" -> mono, "smoother cuts" ->
  crossfade, "hard cuts" -> cut). Grades: natural, warm, cool, cinematic
  (teal/orange, filmic), punchy (contrast, saturated), soft (faded, gentle),
  mono (black and white). Joins: cut, crossfade, dip (through black).
- summary: one plain sentence for the editor about what you changed (and
  anything you couldn't do)."""


@dataclass
class EditResult:
    rows: list[dict]
    hook_text: str
    cta_text: str
    summary: str
    target: int | None
    grade: str | None = None        # None = unchanged
    transition: str | None = None
    post_caption: str = ""
    hashtags: list[str] | None = None


def _f(v, d=0.0) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return d


def _bounds(d: dict, segs: dict[str, dict]) -> tuple[float, float]:
    """How far a current shot may be re-trimmed: its whole moment if known,
    else only within its current window."""
    s = segs.get(d.get("segment_id") or "")
    if s:
        return min(_f(s["start_s"]), _f(d["src_start_s"])), max(_f(s["end_s"]), _f(d["src_end_s"]))
    return _f(d["src_start_s"]), _f(d["src_end_s"])


def build_prompt(reel: dict, current: list[dict], segs: dict[str, dict], cands: list[dict],
                 instruction: str, current_look: Look | None = None,
                 style: dict | None = None) -> tuple[str, dict[str, dict], dict[str, dict]]:
    cur_refs: dict[str, dict] = {}
    new_refs: dict[str, dict] = {}
    settings = reel.get("settings") or {}
    lines = [
        f"Reel: {reel.get('title')}: {reel.get('purpose') or ''}",
        (f"Target length: {reel.get('target_duration_s') or 'flexible'}s. "
         f"Current length: {round(sum(_f(d['src_end_s']) - _f(d['src_start_s']) for d in current), 1)}s."),
        f"Current opening text: {json.dumps(settings.get('hook_text') or '')}",
        f"Current closing text: {json.dumps(settings.get('cta_text') or '')}",
        f"Current look: grade {(current_look or Look()).grade}, joins {(current_look or Look()).transition}.",
        f"Current post caption: {json.dumps(settings.get('post_caption') or '')}",
        f"Current hashtags: {json.dumps(settings.get('hashtags') or [])}",
        *(styles.prompt_lines(style) if style else []),
        f"Request: {instruction}",
        "",
        "Current shots, in order:",
    ]
    for i, d in enumerate(current):
        ref = f"c{i + 1}"
        cur_refs[ref] = d
        s = segs.get(d.get("segment_id") or "") or {}
        lo, hi = _bounds(d, segs)
        lines.append(json.dumps({
            "ref": ref, "seconds": round(_f(d["src_end_s"]) - _f(d["src_start_s"]), 1), "max": round(hi - lo, 1),
            "locked": bool(d.get("locked")), "shot": s.get("shot_type") or "",
            **({"new_background": True} if (d.get("background") or {}).get("mode") else {}),
            "text": str((d.get("text_overlay") or {}).get("text") or ""),
            "desc": (s.get("description") or "")[:200],
        }, ensure_ascii=False))
    lines += ["", "Other usable moments, best first:"]
    for i, c in enumerate(cands):
        ref = f"m{i + 1}"
        new_refs[ref] = c
        lines.append(json.dumps({"ref": ref, "max": c["seconds"], "shot": c["shot"], "theme": c["theme"],
                                 "fit": c["rel"], "desc": c["desc"]}, ensure_ascii=False))
    return "\n".join(lines), cur_refs, new_refs


def apply_edit(reply: dict, current: list[dict], segs: dict[str, dict], cur_refs: dict[str, dict],
               new_refs: dict[str, dict], keep_audio: bool) -> list[dict]:
    """The model's proposal → validated decision rows (positions 0..n). Pure."""
    out: list[dict] = []
    used_cur: set[str] = set()
    used_seg: set[str] = set()
    for item in reply.get("shots", []):
        ref = str(item.get("ref") or "")
        sec = _f(item.get("seconds"))
        if ref in cur_refs:
            d = cur_refs[ref]
            if d["id"] in used_cur:
                continue
            used_cur.add(d["id"])
            row = dict(d)
            if not d.get("locked") and sec > 0:
                # Re-trim centred on what was there, staying inside the moment.
                lo, hi = _bounds(d, segs)
                length = max(planner.MIN_SHOT_S, min(sec, hi - lo))
                mid = (_f(d["src_start_s"]) + _f(d["src_end_s"])) / 2
                a = max(lo, min(mid - length / 2, hi - length))
                row["src_start_s"], row["src_end_s"] = round(a, 3), round(a + length, 3)
        elif ref in new_refs:
            c = new_refs[ref]
            if c["id"] in used_seg:
                continue
            a, b = planner._window(c, sec or c["seconds"])
            row = {"segment_id": c["id"], "asset_id": c["asset_id"], "src_start_s": a, "src_end_s": b,
                   "crop": {}, "audio": {"keep": keep_audio, "gain": 1.0}, "transition": {"type": "cut"},
                   "enhance": {f: True for f in c.get("fixable", []) if f in ("stabilise", "brighten", "sharpen")},
                   "text_overlay": {"role": "build"}, "locked": False}
        else:
            continue  # unknown ref: never invent footage
        if not row.get("locked") and "text" in item:
            row["text_overlay"] = {**(row.get("text_overlay") or {}), "text": styles._s(item.get("text"), 60)}
        if row.get("segment_id"):
            used_seg.add(row["segment_id"])
        out.append(row)

    # Locked shots the model dropped go back where they were.
    for i, d in enumerate(current):
        if d.get("locked") and d["id"] not in used_cur:
            out.insert(min(i, len(out)), dict(d))
            used_cur.add(d["id"])

    if not out:
        raise MediaError("The AI couldn't make that change without removing every shot. Try rephrasing.")
    for i, r in enumerate(out):
        r["position"] = i
    return out


def edit_reel(llm: LLM, reel: dict, current: list[dict], segs: dict[str, dict], cands: list[dict],
              instruction: str, keep_audio: bool = True, current_look: Look | None = None,
              style: dict | None = None) -> EditResult:
    prompt, cur_refs, new_refs = build_prompt(reel, current, segs, cands, instruction, current_look, style)
    reply = llm.json(SYSTEM, prompt, SCHEMA)
    rows = apply_edit(reply, current, segs, cur_refs, new_refs, keep_audio)
    settings = reel.get("settings") or {}
    target = int(_f(reply.get("target_duration_s"))) or None
    return EditResult(
        rows=rows,
        hook_text=str(reply.get("hook_text") if reply.get("hook_text") is not None
                      else settings.get("hook_text") or "").strip()[:80],
        cta_text=str(reply.get("cta_text") if reply.get("cta_text") is not None
                     else settings.get("cta_text") or "").strip()[:80],
        summary=str(reply.get("summary") or "").strip()[:400],
        target=max(5, min(180, target)) if target else None,
        grade=reply.get("grade") if reply.get("grade") in GRADES else None,
        transition=reply.get("transition") if reply.get("transition") in TRANSITIONS else None,
        post_caption=str(reply.get("post_caption") if reply.get("post_caption") is not None
                         else settings.get("post_caption") or "").strip()[:1200],
        hashtags=(styles.clean_hashtags(reply.get("hashtags")) if isinstance(reply.get("hashtags"), list)
                  else list(settings.get("hashtags") or [])),
    )
