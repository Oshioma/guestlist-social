"""Multi-reel planning: turn matched footage into distinct, structured reels.

Split of responsibilities:
  * Claude does the creative part: find separate stories in the footage,
    give each reel a purpose, pick and order shots, suggest a hook/CTA.
  * This module enforces the rules, deterministically, whatever the model said:
      - only real, usable, non-"avoid" segments (unknown ids are dropped)
      - no footage reused across reels unless the project allows it
      - each shot trimmed inside its segment, durations fitted to the target
      - no padding: a reel short on strong footage stays short (and says so),
        and a reel that can't stand on its own is dropped with a reason,
        which is how "we recommend 3 reels, not 5" happens.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field

from . import styles
from .matcher import LLM

MIN_SHOT_S = 0.8
MAX_CANDIDATES = 220
MIN_SHOTS_PER_REEL = 3
WEAK = 0.3          # relevance below this never enters a plan
DEFAULT_TARGETS = (15, 90)

PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "recommended_count": {"type": "integer"},
        "reason": {"type": "string"},
        "reels": {"type": "array", "items": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "theme": {"type": "string"},
                "purpose": {"type": "string"},
                "target_duration_s": {"type": "integer"},
                "hook_text": {"type": "string"},
                "cta_text": {"type": "string"},
                "post_caption": {"type": "string"},
                "hashtags": {"type": "array", "items": {"type": "string"}},
                "shots": {"type": "array", "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "seconds": {"type": "number"},
                        "role": {"type": "string", "enum": ["hook", "build", "detail", "payoff", "close"]},
                        "beat": {"type": "string"},
                        "text": {"type": "string"},
                    },
                    "required": ["id", "seconds", "role", "beat", "text"],
                    "additionalProperties": False}},
            },
            "required": ["title", "theme", "purpose", "target_duration_s", "hook_text", "cta_text",
                         "post_caption", "hashtags", "shots"],
            "additionalProperties": False}},
        "notes": {"type": "string"},
    },
    "required": ["recommended_count", "reason", "reels", "notes"],
    "additionalProperties": False,
}

SYSTEM = """You are a senior social media video editor planning Reels from
pre-analysed footage. You only see text descriptions of footage moments;
each has an id, its length in seconds, shot type, theme, and scores:
rel = fit with the brief, brand = brand fit, int = visual interest,
tech = technical quality, sim = similarity to a stronger moment.

Plan reels that feel intentionally edited, not stitched together:
- Each reel has its own purpose and tells one coherent visual story. Don't
  split footage evenly; find genuinely different angles (e.g. "The food",
  "Behind the scenes", "The experience").
- Open with the most striking, relevant moment (role "hook"); no slow intros.
- Mix wide, medium and close-up shots where available; vary shot lengths to
  the requested pace; avoid near-duplicates (high sim) next to each other.
- Build to a satisfying ending; if there's a call to action, the last shot
  should suit it.
- Prefer relevant footage over pretty footage: a slightly imperfect shot of
  exactly the right subject beats a perfect irrelevant one.
- Cover the must-haves where footage exists. Never claim footage shows
  something its description doesn't.
- Use only ids from the list. "seconds" is how long to use the moment (at
  most its length).
- Quality over quantity: if the footage can't support the requested number
  of reels at a good standard, plan fewer and explain why in "reason".
  Never pad a reel with weak or irrelevant moments to hit a length; a
  shorter strong reel is better.
- hook_text: optional short on-screen opening line (max 8 words, may be
  empty). cta_text: the closing call to action if the brief has one.
- Follow the requested style: its story beats (name each shot's "beat"),
  its hook formula, and its on-screen text rule. A shot's "text" is the
  on-screen line shown over it (max 7 words; empty when the style says so).
  Text must be true to the footage and the brief: never promise offers,
  prices or claims the brief doesn't make.
- post_caption: the written caption to publish under the reel, in the
  client's voice and the style's tone: 1-3 short sentences, ending with the
  call to action if there is one. No hashtags in it; put those in
  "hashtags" (words without '#', relevant and specific, the style's count).
- Titles are short and descriptive for the team, not clickbait."""


@dataclass
class PlannedShot:
    segment_id: str
    asset_id: str
    start_s: float
    end_s: float
    role: str
    enhance: dict = field(default_factory=dict)
    beat: str = ""
    text: str = ""


@dataclass
class PlannedReel:
    title: str
    theme: str
    purpose: str
    target_duration_s: int
    hook_text: str
    cta_text: str
    shots: list[PlannedShot]
    notes: list[str] = field(default_factory=list)
    post_caption: str = ""
    hashtags: list[str] = field(default_factory=list)

    @property
    def duration_s(self) -> float:
        return round(sum(s.end_s - s.start_s for s in self.shots), 2)


@dataclass
class Plan:
    reels: list[PlannedReel]
    requested: int | None
    recommended: int
    reason: str
    notes: str
    dropped: list[dict]
    candidates: int
    unused_relevant: int


def _f(v, d=0.0) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return d


def rank(c: dict) -> float:
    return 0.45 * c["rel"] + 0.15 * c["brand"] + 0.2 * c["int"] + 0.2 * c["tech"] - 0.15 * max(0.0, c["sim"] - 0.85)


def candidates(segments: list[dict], matches: dict[str, dict], excluded_assets: set[str] = frozenset()) -> list[dict]:
    """Segments eligible for a plan, best first. Pure."""
    out = []
    for s in segments:
        m = matches.get(s["id"])
        if not m or not s.get("usable") or m.get("avoid_hit") or s["asset_id"] in excluded_assets:
            continue
        dur = _f(s["end_s"]) - _f(s["start_s"])
        rel = _f(m.get("score_relevance"))
        if dur < MIN_SHOT_S or rel < WEAK:
            continue
        out.append({
            "id": s["id"], "asset_id": s["asset_id"],
            "start_s": _f(s["start_s"]), "end_s": _f(s["end_s"]), "seconds": round(dur, 1),
            "shot": s.get("shot_type") or "", "theme": m.get("category") or "Other",
            "rel": round(rel, 2), "brand": round(_f(m.get("score_brand")), 2),
            "int": round(_f(s.get("score_interest"), 0.5), 2), "tech": round(_f(s.get("score_technical"), 0.5), 2),
            "sim": round(_f(m.get("score_similarity")), 2),
            "must": list(m.get("matched_must_have") or []),
            "desc": (s.get("description") or "")[:240],
            "fixable": list(s.get("fixable") or []),
        })
    out.sort(key=rank, reverse=True)
    return out[:MAX_CANDIDATES]


def _prompt(project: dict, client: dict, req: dict, style: dict | None, cands: list[dict],
            instruction: str, force_count: bool) -> str:
    n = project.get("reel_count")
    dur = project.get("reel_duration_s")
    if n:
        count_line = (f"Make exactly {n} reels; the user insists, so stretch the footage as well as you can, "
                      "but still never use footage that isn't in the list." if force_count
                      else f"Requested: {n} reels (plan fewer if the footage can't support {n} good ones).")
    else:
        count_line = "Number of reels: recommend the right number for this footage (1-6)."
    lines = [
        f"Client: {client.get('name')}. Tone: {', '.join(client.get('tone') or []) or 'not set'}.",
        f"Client style notes: {client.get('editing_notes') or '-'}",
        f"Objective: {project.get('objective') or '-'}",
        f"Brief summary: {req.get('summary') or project.get('brief') or '-'}",
        f"Themes: {json.dumps(req.get('themes', []))}",
        f"Key messages: {json.dumps(req.get('key_messages', []))}",
        f"Must-haves: {json.dumps(req.get('must_haves', []))}",
        f"Call to action: {project.get('call_to_action') or '-'}",
        count_line,
        (f"Length: about {dur}s per reel." if dur else "Length: choose per reel, 15-60s, by how much strong footage there is."),
        f"Format: {project.get('aspect_ratio', '9:16')}.",
        *styles.prompt_lines(style),
        f"Footage may repeat across reels: {'yes' if project.get('allow_reuse') else 'no'}.",
    ]
    if instruction:
        lines.append(f"Extra direction from the editor: {instruction}")
    lines.append(f"\nFootage moments ({len(cands)}), best first:")
    for c in cands:
        lines.append(json.dumps({k: c[k] for k in ("id", "seconds", "shot", "theme", "rel", "brand", "int", "tech",
                                                   "sim", "must", "desc")}, ensure_ascii=False))
    return "\n".join(lines)


def _window(c: dict, seconds: float) -> tuple[float, float]:
    """Trim inside the segment. Centred: the very start/end of a take is
    where awkward camera settling and cut-offs live."""
    seconds = max(MIN_SHOT_S, min(seconds, c["end_s"] - c["start_s"]))
    mid = (c["start_s"] + c["end_s"]) / 2
    a = max(c["start_s"], mid - seconds / 2)
    b = min(c["end_s"], a + seconds)
    a = max(c["start_s"], b - seconds)
    return round(a, 3), round(b, 3)


def fit_reel(shots: list[tuple[dict, float, str]], target: float) -> tuple[list[tuple[dict, float, str]], list[str]]:
    """Fit shot lengths to the target. Returns shots + notes. Pure."""
    notes: list[str] = []
    shots = [(c, max(MIN_SHOT_S, min(sec, c["end_s"] - c["start_s"])), role) for c, sec, role in shots]
    total = sum(s for _, s, _ in shots)
    hi, lo = target * 1.08, target * 0.75

    if total > hi:
        # Trim every shot pro-rata (not below the minimum)…
        factor = hi / total
        shots = [(c, max(MIN_SHOT_S, s * factor), r) for c, s, r in shots]
        total = sum(s for _, s, _ in shots)
        # …then drop the weakest middle shots, keeping the hook and the ending.
        while total > hi and len(shots) > MIN_SHOTS_PER_REEL:
            middle = range(1, len(shots) - 1)
            k = min(middle, key=lambda i: rank(shots[i][0]))
            total -= shots[k][1]
            shots.pop(k)
    elif total < lo:
        # Use more of each moment before calling the reel short.
        room = sum((c["end_s"] - c["start_s"]) - s for c, s, _ in shots)
        need = target - total
        if room > 0:
            take = min(1.0, need / room)
            shots = [(c, s + ((c["end_s"] - c["start_s"]) - s) * take, r) for c, s, r in shots]
            total = sum(s for _, s, _ in shots)
        if total < lo:
            notes.append(f"Only {round(total)}s of strong footage for this idea, kept short rather than padded.")
    return shots, notes


def build_plan(llm: LLM, project: dict, client: dict, req: dict, style: dict | None, cands: list[dict],
               instruction: str = "", force_count: bool = False) -> tuple[Plan, dict]:
    if not cands:
        return Plan([], project.get("reel_count"), 0,
                    "None of the footage fits the brief well enough to make a reel.", "", [], 0, 0), {}

    data = llm.json(SYSTEM, _prompt(project, client, req, style, cands, instruction, force_count), PLAN_SCHEMA)
    by_id = {c["id"]: c for c in cands}
    allow_reuse = bool(project.get("allow_reuse"))
    fixed_target = project.get("reel_duration_s")
    used: set[str] = set()
    tag_limit = styles.recipe(style)["post_caption"]["hashtags"] if styles.has_recipe(style) else 8
    reels: list[PlannedReel] = []
    dropped: list[dict] = []

    for r in data.get("reels", [])[:12]:
        title = str(r.get("title") or "Reel").strip()[:120]
        picked: list[tuple[dict, float, str]] = []
        words: dict[str, tuple[str, str]] = {}
        seen_here: set[str] = set()
        for sh in r.get("shots", []):
            c = by_id.get(str(sh.get("id")))
            if not c or c["id"] in seen_here or (not allow_reuse and c["id"] in used):
                continue  # unknown id, duplicate, or already in an earlier reel
            seen_here.add(c["id"])
            picked.append((c, _f(sh.get("seconds"), c["seconds"]), str(sh.get("role") or "build")))
            words[c["id"]] = (styles._s(sh.get("beat"), 40), styles._s(sh.get("text"), 60))
        target = int(fixed_target or max(DEFAULT_TARGETS[0], min(DEFAULT_TARGETS[1], int(_f(r.get("target_duration_s"), 30)))))

        if len(picked) < MIN_SHOTS_PER_REEL:
            dropped.append({"title": title, "reason": "Not enough distinct usable footage for this idea."})
            continue
        fitted, notes = fit_reel(picked, target)
        total = sum(s for _, s, _ in fitted)
        if total < min(8.0, target * 0.4):
            dropped.append({"title": title, "reason": f"Only {round(total)}s of strong footage, too thin to stand alone."})
            continue

        shots = []
        for c, sec, role in fitted:
            a, b = _window(c, sec)
            beat, text = words.get(c["id"], ("", ""))
            shots.append(PlannedShot(c["id"], c["asset_id"], a, b, role,
                                     {f: True for f in c["fixable"] if f in ("stabilise", "brighten", "sharpen")},
                                     beat=beat, text=text))
        used.update(s.segment_id for s in shots)
        reels.append(PlannedReel(
            title=title,
            theme=str(r.get("theme") or "")[:120],
            purpose=str(r.get("purpose") or "")[:400],
            target_duration_s=target,
            hook_text=str(r.get("hook_text") or "").strip()[:80],
            cta_text=str(r.get("cta_text") or "").strip()[:80],
            shots=shots,
            notes=notes,
            post_caption=str(r.get("post_caption") or "").strip()[:1200],
            hashtags=styles.clean_hashtags(r.get("hashtags"), tag_limit),
        ))

    requested = project.get("reel_count")
    reason = str(data.get("reason") or "").strip()[:600]
    if requested and len(reels) < requested and not reason:
        reason = f"The footage supports {len(reels)} strong reel{'s' if len(reels) != 1 else ''}, not {requested}."
    relevant_ids = {c["id"] for c in cands if c["rel"] >= 0.5}
    plan = Plan(
        reels=reels,
        requested=requested,
        recommended=len(reels),
        reason=reason,
        notes=str(data.get("notes") or "").strip()[:600],
        dropped=dropped,
        candidates=len(cands),
        unused_relevant=len(relevant_ids - used),
    )
    return plan, data
