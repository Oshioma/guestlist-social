"""Match analysed footage to the client brief + brand.

Scores are kept separate (never collapsed into one number):
  relevance   — how well a segment serves THIS brief (LLM, from descriptions)
  brand       — fit with the client's tone/style (LLM)
  technical   — from computer vision (analysis.py)
  interest    — visual interest (vision model)
  similarity  — how close it is to a stronger segment (embeddings) → repetition

Honesty rules: must-have shots are only "found" when a segment's description
supports it; anything else is reported as missing. The LLM sees descriptions
and never invents segments — ids it returns that we didn't send are dropped.
"""

from __future__ import annotations

import json
import math
import os
from dataclasses import dataclass, field
from typing import Protocol

from . import costs

RELEVANT = 0.5  # relevance ≥ this counts as a match


class LLM(Protocol):
    usage: dict

    def json(self, system: str, user: str, schema: dict) -> dict: ...


class ClaudeLLM:
    """Claude via the official SDK with structured JSON output."""

    def __init__(self, model: str | None = None, effort: str | None = None):
        import anthropic

        self.client = anthropic.Anthropic()
        self.model = model or os.environ.get("VIDEO_CLAUDE_MODEL", "claude-opus-5-5")
        self.effort = effort or os.environ.get("VIDEO_CLAUDE_EFFORT", "low")
        self.usage = {"requests": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0}

    def json(self, system: str, user: str, schema: dict) -> dict:
        resp = self.client.beta.messages.create(
            model=self.model,
            max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",  # a policy decline re-runs on a fallback model
            system=[{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
            messages=[{"role": "user", "content": user}],
            output_config={"effort": self.effort, "format": {"type": "json_schema", "schema": schema}},
        )
        self.usage["requests"] += 1
        self.usage["input_tokens"] += resp.usage.input_tokens or 0
        self.usage["output_tokens"] += resp.usage.output_tokens or 0
        self.usage["cache_read_tokens"] += getattr(resp.usage, "cache_read_input_tokens", 0) or 0
        costs.record_claude(self.model, resp.usage)
        if resp.stop_reason == "refusal":
            raise RuntimeError("The AI declined to score this footage.")
        if resp.stop_reason == "max_tokens":
            raise RuntimeError("AI response was cut off (too many segments in one batch).")
        text = next(b.text for b in resp.content if b.type == "text")
        return json.loads(text)


# ── Brief → requirements ──────────────────────────────────────────────────

_REQ_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "themes": {"type": "array", "items": {"type": "string"}},
        "must_haves": {"type": "array", "items": {
            "type": "object",
            "properties": {"id": {"type": "string"}, "text": {"type": "string"}},
            "required": ["id", "text"], "additionalProperties": False}},
        "avoid": {"type": "array", "items": {
            "type": "object",
            "properties": {"id": {"type": "string"}, "text": {"type": "string"}},
            "required": ["id", "text"], "additionalProperties": False}},
        "key_messages": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["summary", "themes", "must_haves", "avoid", "key_messages"],
    "additionalProperties": False,
}

_REQ_SYSTEM = """You turn a social media video brief into a checklist for footage selection.
- must_haves: specific shots/subjects the brief explicitly asks for (from
  "must-have shots" and clear asks in the brief, e.g. "close-ups of fresh
  ingredients"). One concrete visual per item. Ids m1, m2, ...
- avoid: things to keep out (project "avoid" + the client's standing
  exclusions). Ids a1, a2, ...
- themes: 3-8 short content themes the brief cares about, preferring the
  client's content pillars' exact names where they fit.
- key_messages: what viewers should take away.
Do not invent requirements that aren't in the text."""


def parse_brief(llm: LLM, project: dict, client: dict) -> dict:
    lines = [
        f"Client: {client.get('name')}",
        f"Tone: {', '.join(client.get('tone') or []) or 'not set'}",
        f"Client style notes: {client.get('editing_notes') or '-'}",
        f"Client always-avoid: {client.get('avoid_notes') or '-'}",
        f"Content pillars: {', '.join(client.get('pillars') or []) or '-'}",
        f"Objective: {project.get('objective') or '-'}",
        f"Brief: {project.get('brief') or '-'}",
        f"Must-have shots: {project.get('must_have') or '-'}",
        f"Avoid: {project.get('avoid') or '-'}",
        f"Key messages: {project.get('key_messages') or '-'}",
        f"Audience: {project.get('audience') or '-'}",
        f"Call to action: {project.get('call_to_action') or '-'}",
        f"Other notes: {project.get('extra_notes') or '-'}",
    ]
    req = llm.json(_REQ_SYSTEM, "\n".join(lines), _REQ_SCHEMA)
    # Normalise ids so later references are reliable.
    req["must_haves"] = [{"id": f"m{i + 1}", "text": m["text"]} for i, m in enumerate(req.get("must_haves", []))]
    req["avoid"] = [{"id": f"a{i + 1}", "text": a["text"]} for i, a in enumerate(req.get("avoid", []))]
    return req


# ── Segment scoring ───────────────────────────────────────────────────────

_SCORE_SCHEMA = {
    "type": "object",
    "properties": {"scores": {"type": "array", "items": {
        "type": "object",
        "properties": {
            "id": {"type": "string"},
            "relevance": {"type": "number"},
            "brand": {"type": "number"},
            "must_have_ids": {"type": "array", "items": {"type": "string"}},
            "avoid_ids": {"type": "array", "items": {"type": "string"}},
            "category": {"type": "string"},
            "rationale": {"type": "string"},
        },
        "required": ["id", "relevance", "brand", "must_have_ids", "avoid_ids", "category", "rationale"],
        "additionalProperties": False}}},
    "required": ["scores"],
    "additionalProperties": False,
}


def _score_system(req: dict, client: dict) -> str:
    return f"""You are a social media editor choosing footage for a client video.
Score each footage segment (described in text) against this brief.

Client: {client.get('name')} — tone: {', '.join(client.get('tone') or []) or 'not set'}.
Style notes: {client.get('editing_notes') or '-'}
Brief summary: {req.get('summary')}
Themes (use one as category, exact text, or "Other"): {json.dumps(req.get('themes', []))}
Must-haves: {json.dumps(req.get('must_haves', []))}
Avoid: {json.dumps(req.get('avoid', []))}
Key messages: {json.dumps(req.get('key_messages', []))}

For every segment return:
- relevance 0-1: how useful for THIS brief (content, not image quality).
  An imperfect shot of exactly the right subject beats a perfect shot of
  something irrelevant.
- brand 0-1: fit with the client's tone and style.
- must_have_ids: only must-haves the description clearly shows. If unsure,
  leave it out. Never assume something is there.
- avoid_ids: avoid items the description clearly shows.
- category: the best theme.
- rationale: max 15 words.
Score every id given, no others."""


def _segment_line(s: dict) -> str:
    t = s.get("technical") or {}
    return json.dumps({
        "id": s["id"],
        "description": s.get("description") or "",
        "subjects": s.get("subjects") or [],
        "shot": s.get("shot_type"),
        "seconds": round(float(s["end_s"]) - float(s["start_s"]), 1),
        "quality": t.get("quality_summary", ""),
    }, ensure_ascii=False)


def _clamp(v) -> float:
    try:
        return max(0.0, min(1.0, float(v)))
    except (TypeError, ValueError):
        return 0.0


def score_segments(llm: LLM, req: dict, client: dict, segments: list[dict], batch: int = 60) -> dict[str, dict]:
    system = _score_system(req, client)
    valid_m = {m["id"] for m in req.get("must_haves", [])}
    valid_a = {a["id"] for a in req.get("avoid", [])}
    out: dict[str, dict] = {}
    for i in range(0, len(segments), batch):
        chunk = segments[i:i + batch]
        ids = {s["id"] for s in chunk}
        data = llm.json(system, "Segments:\n" + "\n".join(_segment_line(s) for s in chunk), _SCORE_SCHEMA)
        for r in data.get("scores", []):
            sid = str(r.get("id"))
            if sid not in ids:
                continue  # never accept ids we didn't send
            out[sid] = {
                "relevance": _clamp(r.get("relevance")),
                "brand": _clamp(r.get("brand")),
                "must_have_ids": [m for m in r.get("must_have_ids", []) if m in valid_m],
                "avoid_ids": [a for a in r.get("avoid_ids", []) if a in valid_a],
                "category": str(r.get("category") or "Other")[:80],
                "rationale": str(r.get("rationale") or "")[:200],
            }
    return out


# ── Similarity + report (pure, testable) ──────────────────────────────────


def _cos(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def combined(s: dict, m: dict) -> float:
    """Ranking helper for similarity ordering + report ordering only."""
    return 0.5 * m["relevance"] + 0.2 * m["brand"] + 0.2 * float(s.get("score_technical") or 0) + \
        0.1 * float(s.get("score_interest") or 0)


def similarity_scores(segments: list[dict], matches: dict[str, dict]) -> dict[str, float]:
    """For each segment: max visual similarity to any stronger segment (0..1).
    Adjacent moments of the same take are expected to look alike, so a
    segment is only compared with segments from other files or ≥ 5 s away."""
    ranked = sorted((s for s in segments if s["id"] in matches),
                    key=lambda s: combined(s, matches[s["id"]]), reverse=True)
    out: dict[str, float] = {}
    for i, s in enumerate(ranked):
        best = 0.0
        for t in ranked[:i]:
            same_file = s["asset_id"] == t["asset_id"]
            if same_file and abs(float(s["start_s"]) - float(t["start_s"])) < 5:
                continue
            best = max(best, _cos(s.get("embedding") or [], t.get("embedding") or []))
        out[s["id"]] = round(max(0.0, best), 3)
    return out


@dataclass
class MatchResult:
    rows: list[dict]
    report: dict = field(default_factory=dict)


def build_matches(project_id: str, req: dict, segments: list[dict], scores: dict[str, dict],
                  assets: list[dict]) -> MatchResult:
    sim = similarity_scores(segments, scores)
    rows = []
    for s in segments:
        m = scores.get(s["id"])
        if not m:
            continue
        avoid_hit = bool(m["avoid_ids"])
        rows.append({
            "project_id": project_id,
            "segment_id": s["id"],
            "score_relevance": 0.0 if avoid_hit else m["relevance"],
            "score_brand": m["brand"],
            "score_similarity": sim.get(s["id"], 0.0),
            "matched_must_have": m["must_have_ids"],
            "category": m["category"],
            "rationale": m["rationale"],
            "avoid_hit": avoid_hit,
        })

    by_id = {s["id"]: s for s in segments}
    usable = [s for s in segments if s.get("usable")]
    good_rows = [r for r in rows if by_id[r["segment_id"]].get("usable") and not r["avoid_hit"]]

    must = []
    for mh in req.get("must_haves", []):
        hits = sorted(
            (r for r in good_rows if mh["id"] in r["matched_must_have"] and r["score_relevance"] >= RELEVANT),
            key=lambda r: r["score_relevance"], reverse=True,
        )
        must.append({"id": mh["id"], "text": mh["text"], "found": len(hits),
                     "segment_ids": [r["segment_id"] for r in hits[:6]]})

    cats: dict[str, list[dict]] = {}
    for r in good_rows:
        if r["score_relevance"] >= RELEVANT:
            cats.setdefault(r["category"], []).append(r)
    categories = sorted(
        ({"name": k, "count": len(v),
          "segment_ids": [r["segment_id"] for r in sorted(v, key=lambda r: r["score_relevance"], reverse=True)[:8]]}
         for k, v in cats.items()),
        key=lambda c: c["count"], reverse=True,
    )

    reasons: dict[str, int] = {}
    for s in segments:
        if not s.get("usable"):
            key = s.get("unusable_reason") or "Unusable"
            reasons[key] = reasons.get(key, 0) + 1

    ready = [a for a in assets if a.get("analysed_at")]
    report = {
        "requirements": req,
        "stats": {
            "files": len(assets),
            "files_analysed": len(ready),
            "files_failed": sum(1 for a in assets if a.get("status") == "failed"),
            "footage_s": round(sum(float(a.get("duration_s") or 0) for a in ready), 1),
            "segments": len(segments),
            "usable": len(usable),
            "relevant": sum(1 for r in good_rows if r["score_relevance"] >= RELEVANT),
            "excluded_technical": len(segments) - len(usable),
            "excluded_avoid": sum(1 for r in rows if r["avoid_hit"]),
        },
        "must_haves": must,
        "missing": [m for m in must if m["found"] == 0],
        "categories": categories,
        "excluded_reasons": reasons,
    }
    return MatchResult(rows=rows, report=report)
