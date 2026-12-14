"""Job handlers for footage analysis (per file) and brief matching (per project)."""

from __future__ import annotations

import logging
import os
import subprocess
import tempfile
import uuid
from collections import Counter
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from . import analysis, matcher, orient, planner, styles
from .vision import (
    ClaudeVision,
    Description,
    FallbackVision,
    GeminiVision,
    SegmentFrames,
    VisionProvider,
)

log = logging.getLogger("gl_video")
DERIVED = "video-derived"
BATCH = 8                 # segments per vision request
MAX_DESCRIBE = int(os.environ.get("VIDEO_MAX_DESCRIBE_PER_FILE", "400"))
MAX_CLIP_RECHECK = 25     # ambiguous segments re-checked with a short clip
CLIP_CONFIDENCE = 0.5


class ConfigError(Exception):
    """Missing configuration. Retrying won't help."""


def default_vision() -> VisionProvider:
    """Gemini (cheap, watches video) with Claude as the backup when Gemini is
    out of quota or down. Either one alone works too."""
    gemini = bool(os.environ.get("GEMINI_API_KEY"))
    claude = bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"))
    if gemini and claude:
        return FallbackVision(GeminiVision(), ClaudeVision)
    if gemini:
        return GeminiVision()
    if claude:
        return ClaudeVision()
    raise ConfigError("Footage analysis isn't set up yet (no GEMINI_API_KEY or ANTHROPIC_API_KEY on the worker).")


def default_llm() -> matcher.LLM:
    if not (os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")):
        raise ConfigError("Brief matching isn't set up yet (ANTHROPIC_API_KEY missing on the worker).")
    return matcher.ClaudeLLM()


def default_plan_llm() -> matcher.LLM:
    default_llm()  # same configuration check
    # Planning is the creative step: more thinking than per-segment scoring.
    return matcher.ClaudeLLM(effort=os.environ.get("VIDEO_CLAUDE_PLAN_EFFORT", "medium"))


VISION_FACTORY: Callable[[], VisionProvider] = default_vision
LLM_FACTORY: Callable[[], matcher.LLM] = default_llm
PLAN_LLM_FACTORY: Callable[[], matcher.LLM] = default_plan_llm


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _client_context(supa, client_id) -> dict:
    client = supa.select_one("clients", {"id": client_id}, "id,name") or {}
    settings = supa.select_one("video_client_settings", {"client_id": client_id}) or {}
    pillars = supa.select_many("content_pillars", {"client_id": f"eq.{client_id}", "archived": "is.false",
                                                   "order": "sort_order"}, "name")
    return {
        "client_name": client.get("name") or f"Client {client_id}",
        "name": client.get("name") or f"Client {client_id}",
        "tone": settings.get("tone") or [],
        "editing_notes": settings.get("editing_notes") or "",
        "avoid_notes": settings.get("avoid_notes") or "",
        "pillars": [p["name"] for p in pillars],
    }


def _clip_bytes(src: str, start: float, end: float, rotation: int = 0) -> bytes:
    turn = orient.ffmpeg_filter(rotation)
    vf = f"{turn},scale=-2:360" if turn else "scale=-2:360"
    with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp:
        subprocess.run(
            ["ffmpeg", "-nostdin", "-y", "-v", "error", "-ss", f"{start:.3f}", "-t", f"{min(8.0, end - start):.3f}",
             "-i", src, "-vf", vf, "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "32",
             "-movflags", "+faststart", tmp.name],
            check=True, capture_output=True,
        )
        return open(tmp.name, "rb").read()


# ── analyse (one file) ────────────────────────────────────────────────────


def handle_analyse(job) -> None:
    supa = job.supa
    asset = supa.select_one("video_assets", {"id": job.row["asset_id"]})
    if not asset:
        return
    if not asset.get("proxy_path"):
        raise ConfigError("This file has no preview yet, so it can't be analysed.")
    vision = VISION_FACTORY()
    ctx = _client_context(supa, asset["client_id"])
    duration = float(asset.get("duration_s") or 0)

    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "proxy.mp4")
        job.progress(2, "Downloading preview", force=True)
        supa.download(DERIVED, asset["proxy_path"], src)

        job.progress(5, "Finding shots and checking quality", force=True)
        segs = analysis.analyse_technical(
            src, duration, bool(asset.get("has_audio")),
            on_progress=lambda f: job.progress(5 + int(f * 40), "Finding shots and checking quality"),
        )
        ids = [str(uuid.uuid4()) for _ in segs]

        job.progress(46, "Grabbing keyframes", force=True)
        times = [t for s in segs for t in analysis.keyframe_times(s)]
        frames = analysis.grab_keyframes(src, times)

        # Camera turned on its side? Turn the frames upright before anyone
        # (vision model, thumbnails, similarity) looks at them.
        manual = asset.get("rotation_source") == "manual"
        if manual:
            rotation = orient.normalise(asset.get("upright_turn"))
        else:
            job.progress(47, "Checking which way is up", force=True)
            rotation = _detect_rotation(vision, segs, frames)
        if rotation:
            frames = {t: orient.rotate_frame(f, rotation) for t, f in frames.items()}

        # Only send footage worth describing to the vision model.
        candidates = [i for i, s in enumerate(segs) if s.usable and s.duration >= 0.8][:MAX_DESCRIBE]
        batches = [candidates[i:i + BATCH] for i in range(0, len(candidates), BATCH)]
        descs: dict[str, Description] = {}
        done = 0

        def run_batch(batch: list[int]) -> list[Description]:
            payload = [SegmentFrames(
                id=ids[i], start_s=segs[i].start_s, end_s=segs[i].end_s,
                jpegs=[analysis.jpeg(frames[t], 75) for t in analysis.keyframe_times(segs[i])],
                quality_note=segs[i].quality_summary,
            ) for i in batch]
            return vision.describe(payload, ctx)

        with ThreadPoolExecutor(max_workers=4) as pool:
            for result in pool.map(run_batch, batches):
                for d in result:
                    descs[d.id] = d
                done += 1
                job.progress(50 + int(35 * done / max(1, len(batches))), "Describing what's in the footage")

        # Second look (temporal) for the ambiguous ones.
        unsure = [i for i in candidates if ids[i] in descs and descs[ids[i]].confidence < CLIP_CONFIDENCE]
        for i in unsure[:MAX_CLIP_RECHECK]:
            d = vision.describe_clip(ids[i], _clip_bytes(src, segs[i].start_s, segs[i].end_s, rotation), ctx)
            if d:
                descs[ids[i]] = d
        job.progress(88, "Saving analysis", force=True)

        prefix = f"{asset['client_id']}/{asset.get('project_id') or 'library'}/{asset['id']}/seg"
        rows, thumbs = [], []
        for i, s in enumerate(segs):
            mid = analysis.keyframe_times(s)[1]
            frame = frames.get(mid)
            d = descs.get(ids[i])
            usable, reason = s.usable, s.unusable_reason
            if d and d.unusable:
                usable, reason = False, d.unusable_reason or "No usable content"
            tech = dict(s.technical)
            tech["quality_summary"] = s.quality_summary
            if d and d.issues:
                tech["issues"] = d.issues
            if d:
                description = f"{d.description} {s.quality_summary}".strip()
            elif not s.usable:
                description = f"{s.unusable_reason}. {s.quality_summary}"
            else:
                description = None  # over the describe cap
            thumb_path = f"{prefix}/{ids[i]}.jpg" if frame is not None else None
            if frame is not None:
                thumbs.append((thumb_path, analysis.jpeg(frame, 80)))
            rows.append({
                "id": ids[i], "asset_id": asset["id"], "shot_index": s.shot_index,
                "start_s": s.start_s, "end_s": s.end_s,
                "description": description,
                "subjects": d.subjects if d else [],
                "categories": d.categories if d else [],
                "shot_type": d.shot_type if d else None,
                "technical": tech, "flags": s.flags, "fixable": s.fixable,
                "score_technical": s.score_technical,
                "score_interest": d.interest if d else None,
                "usable": usable, "unusable_reason": None if usable else reason,
                "ai_confidence": d.confidence if d else None,
                "embedding": analysis.embed(frame) if frame is not None else None,
                "thumbnail_path": thumb_path,
            })

        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda pt: supa.upload_bytes(DERIVED, pt[0], pt[1], "image/jpeg"), thumbs))

    supa.delete("video_segments", {"asset_id": f"eq.{asset['id']}"})  # re-analysis replaces
    supa.insert("video_segments", rows)

    cats = Counter(c for r in rows if r["usable"] for c in r["categories"])
    best = sorted((r for r in rows if r["usable"] and r["description"]),
                  key=lambda r: r["score_interest"] or 0, reverse=True)[:3]
    meta = dict(asset.get("metadata") or {})
    meta["analysis"] = {
        "segments": len(rows), "usable": sum(1 for r in rows if r["usable"]),
        "described": len(descs), "clip_rechecks": min(len(unsure), MAX_CLIP_RECHECK),
        "vision_usage": dict(getattr(vision, "usage", {})), "at": now_iso(),
    }
    _turn_asset_thumbnail(supa, asset, rotation)
    supa.update("video_assets", {"id": asset["id"]}, {
        "upright_turn": rotation, "rotation_source": "manual" if manual else "auto",
        "analysed_at": now_iso(),
        "categories": [c for c, _ in cats.most_common(5)],
        "ai_summary": " ".join(r["description"].split(". ")[0] + "." for r in best)[:600] or None,
        "metadata": meta,
    })


def _detect_rotation(vision, segs, frames: dict) -> int:
    """Up to 4 frames spread over the usable footage → rotation (0 when unsure)."""
    from .render import _faces

    mids = [analysis.keyframe_times(s)[1] for s in segs if s.usable] or \
           [analysis.keyframe_times(s)[1] for s in segs]
    if len(mids) > 4:
        mids = [mids[round(i * (len(mids) - 1) / 3)] for i in range(4)]
    picked = [frames[t] for t in mids if t in frames]
    try:
        return orient.detect(picked, vision, detect_faces=_faces)
    except Exception as err:  # noqa: BLE001 — orientation is a nicety; never fail the analysis
        log.warning("couldn't check orientation: %s", err)
        return 0


def _turn_asset_thumbnail(supa, asset: dict, rotation: int) -> None:
    """The file's thumbnail is always kept turned by its saved rotation."""
    delta = (orient.normalise(rotation) - orient.normalise(asset.get("upright_turn"))) % 360
    if delta and asset.get("thumbnail_path"):
        _turn_jpeg(supa, asset["thumbnail_path"], delta)


def _turn_jpeg(supa, path: str, delta: int) -> None:
    try:
        with tempfile.NamedTemporaryFile(suffix=".jpg") as tmp:
            supa.download(DERIVED, path, tmp.name)
            with open(tmp.name, "rb") as fh:
                data = fh.read()
        supa.upload_bytes(DERIVED, path, orient.rotate_jpeg(data, delta), "image/jpeg")
    except Exception as err:  # noqa: BLE001 — a sideways thumbnail isn't worth failing for
        log.warning("couldn't turn thumbnail %s: %s", path, err)


# ── orient (one file): fix which way is up, after the fact ────────────────


def handle_orient(job) -> None:
    """Set a file's rotation: from the payload (someone pressed Rotate) or
    detected (files analysed before detection existed). Turns its thumbnails,
    clears the auto framing worked out sideways, and re-makes reels using it."""
    supa = job.supa
    asset = supa.select_one("video_assets", {"id": job.row["asset_id"]})
    if not asset:
        return
    payload = job.row.get("payload") or {}
    old = orient.normalise(asset.get("upright_turn"))
    if "rotation" in payload:
        rotation, source = orient.normalise(payload["rotation"]), "manual"
    else:
        if asset.get("rotation_source") or not asset.get("proxy_path"):
            return  # already decided (or nothing to look at)
        job.progress(10, "Checking which way is up", force=True)
        duration = float(asset.get("duration_s") or 0)
        times = [round(duration * f, 2) for f in (0.15, 0.4, 0.65, 0.9)] if duration > 0 else [0.0]
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "proxy.mp4")
            supa.download(DERIVED, asset["proxy_path"], src)
            frames = analysis.grab_keyframes(src, times)
        from .render import _faces

        rotation = orient.detect(list(frames.values()), VISION_FACTORY(), detect_faces=_faces)
        source = "auto"

    delta = (rotation - old) % 360
    supa.update("video_assets", {"id": asset["id"]}, {"upright_turn": rotation, "rotation_source": source})
    if not delta:
        return

    job.progress(40, "Turning thumbnails", force=True)
    paths = [asset.get("thumbnail_path")] + [s.get("thumbnail_path") for s in supa.select_many(
        "video_segments", {"asset_id": f"eq.{asset['id']}"}, "id,thumbnail_path")]
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda p: _turn_jpeg(supa, p, delta), [p for p in paths if p]))

    # Framing worked out on the sideways picture no longer fits.
    decisions = supa.select_many("video_edit_decisions", {"asset_id": f"eq.{asset['id']}"}, "id,reel_id,crop")
    for d in decisions:
        if d.get("crop"):
            supa.update("video_edit_decisions", {"id": d["id"]}, {"crop": {}})
    job.progress(80, "Re-making reels that use this file", force=True)
    for reel_id in sorted({d["reel_id"] for d in decisions}):
        reel = supa.select_one("video_reels", {"id": reel_id}, "id,version")
        if reel:
            supa.update("video_reels", {"id": reel_id}, {"version": int(reel["version"]) + 1})
            supa.rpc("video_enqueue_render", {"p_reel": reel_id})


# ── match (one project) ───────────────────────────────────────────────────


def handle_match(job) -> None:
    supa = job.supa
    project = supa.select_one("video_projects", {"id": job.row["project_id"]})
    if not project:
        return
    version = project.get("brief_version")
    llm = LLM_FACTORY()
    job.progress(3, "Reading the brief", force=True)

    client = _client_context(supa, project["client_id"])
    assets = supa.select_many("video_assets", {"project_id": f"eq.{project['id']}", "archived": "is.false"},
                              "id,status,duration_s,analysed_at,exclude_from_ai")
    eligible = [a["id"] for a in assets if a.get("analysed_at") and not a.get("exclude_from_ai")]
    segments = []
    for i in range(0, len(eligible), 50):
        ids = ",".join(eligible[i:i + 50])
        segments += supa.select_many(
            "video_segments", {"asset_id": f"in.({ids})"},
            "id,asset_id,start_s,end_s,description,subjects,shot_type,technical,score_technical,"
            "score_interest,usable,unusable_reason,embedding",
        )

    req = matcher.parse_brief(llm, project, client)
    to_score = [s for s in segments if s.get("usable") and s.get("description")]
    job.progress(15, f"Matching {len(to_score)} moments to the brief", force=True)
    scores = matcher.score_segments(llm, req, client, to_score) if to_score else {}
    result = matcher.build_matches(project["id"], req, segments, scores, assets)

    # A newer brief arrived while we worked → its own job will write results.
    latest = supa.select_one("video_projects", {"id": project["id"]}, "brief_version,status")
    if not latest or latest.get("brief_version") != version:
        return

    supa.delete("video_segment_matches", {"project_id": f"eq.{project['id']}"})
    if result.rows:
        supa.insert("video_segment_matches", result.rows)

    report = result.report
    report.update({"brief_version": version, "generated_at": now_iso(),
                   "llm_usage": dict(getattr(llm, "usage", {}))})
    stats = report["stats"]
    msg = (f"{stats['relevant']} moments match the brief"
           + (f" · {len(report['missing'])} requested shot{'s' if len(report['missing']) != 1 else ''} not found"
              if report["missing"] else ""))
    values = {"analysis": report, "status_message": msg}
    if latest.get("status") in ("draft", "analysing", "analysed", "failed"):
        values["status"] = "analysed"
    supa.update("video_projects", {"id": project["id"]}, values)


# ── plan (one project) ────────────────────────────────────────────────────


def _project_segments(supa, project_id: str) -> tuple[list[dict], list[dict]]:
    assets = supa.select_many("video_assets", {"project_id": f"eq.{project_id}", "archived": "is.false"},
                              "id,status,duration_s,analysed_at,exclude_from_ai")
    eligible = [a["id"] for a in assets if a.get("analysed_at") and not a.get("exclude_from_ai")]
    segments: list[dict] = []
    for i in range(0, len(eligible), 50):
        ids = ",".join(eligible[i:i + 50])
        segments += supa.select_many(
            "video_segments", {"asset_id": f"in.({ids})"},
            "id,asset_id,start_s,end_s,description,shot_type,fixable,score_technical,score_interest,usable",
        )
    return assets, segments


def handle_plan(job) -> None:
    supa = job.supa
    project = supa.select_one("video_projects", {"id": job.row["project_id"]})
    if not project:
        return
    report = project.get("analysis") or {}
    if not report.get("requirements"):
        raise ConfigError("The footage hasn't been checked against the brief yet.")
    payload = job.row.get("payload") or {}
    instruction = str(payload.get("instruction") or "").strip()[:1000]
    force_count = bool(payload.get("force_count"))

    llm = PLAN_LLM_FACTORY()
    supa.update("video_projects", {"id": project["id"]},
                {"status": "planning", "status_message": "Planning your reels"})
    job.progress(5, "Gathering the best moments", force=True)

    client = _client_context(supa, project["client_id"])
    settings = supa.select_one("video_client_settings", {"client_id": project["client_id"]}) or {}
    style = (supa.select_one("video_style_presets", {"id": project["style_preset_id"]})
             if project.get("style_preset_id") else None)
    if style and style.get("name") == "Let AI choose":
        style = None
    _, segments = _project_segments(supa, project["id"])
    matches = {m["segment_id"]: m for m in supa.select_many(
        "video_segment_matches", {"project_id": f"eq.{project['id']}"},
        "segment_id,score_relevance,score_brand,score_similarity,matched_must_have,category,avoid_hit",
    )}
    cands = planner.candidates(segments, matches)

    job.progress(20, f"Planning reels from {len(cands)} strong moments", force=True)
    plan, _raw = planner.build_plan(llm, project, client, report["requirements"], style, cands,
                                    instruction=instruction, force_count=force_count)
    job.progress(85, "Saving the plan", force=True)

    keep_audio = bool(settings.get("keep_natural_audio", True))
    text_mode = styles.text_mode(style)
    reel_rows, decision_rows = [], []
    for i, r in enumerate(plan.reels):
        rid = str(uuid.uuid4())
        reel_rows.append({
            "id": rid, "project_id": project["id"], "position": i, "title": r.title, "theme": r.theme,
            "purpose": r.purpose, "target_duration_s": r.target_duration_s,
            "aspect_ratio": project.get("aspect_ratio") or "9:16", "status": "planned",
            "duration_s": r.duration_s,
            "settings": {"hook_text": r.hook_text, "cta_text": r.cta_text,
                         # A style with a recipe writes the reel's words, so show them;
                         # older presets keep text optional, as before.
                         "show_text": text_mode != "none" and styles.has_recipe(style),
                         "text_mode": text_mode,
                         "post_caption": r.post_caption, "hashtags": r.hashtags,
                         "notes": r.notes, "style": style["name"] if style else None},
        })
        for j, sh in enumerate(r.shots):
            decision_rows.append({
                "reel_id": rid, "position": j, "segment_id": sh.segment_id, "asset_id": sh.asset_id,
                "src_start_s": sh.start_s, "src_end_s": sh.end_s,
                "audio": {"keep": keep_audio, "gain": 1.0},
                "transition": {"type": "cut"},
                "enhance": sh.enhance,
                "text_overlay": {"role": sh.role, "beat": sh.beat, "text": sh.text},
            })

    # A new plan replaces the old one (the user asked for it), made videos too.
    old_files = [p for r in supa.select_many("video_reels", {"project_id": f"eq.{project['id']}"},
                                             "id,render_path,thumbnail_path")
                 for p in (r.get("render_path"), r.get("thumbnail_path")) if p]
    supa.delete("video_reels", {"project_id": f"eq.{project['id']}"})
    if old_files:
        try:
            supa.remove(DERIVED, old_files)
        except Exception as err:  # noqa: BLE001 — leftovers are harmless
            log.warning("couldn't remove old reel files: %s", err)
    if reel_rows:
        supa.insert("video_reels", reel_rows)
        supa.insert("video_edit_decisions", decision_rows)

    summary = {
        "generated_at": now_iso(), "requested": plan.requested, "planned": len(plan.reels),
        "reason": plan.reason, "notes": plan.notes, "dropped": plan.dropped,
        "candidates": plan.candidates, "unused_relevant": plan.unused_relevant,
        "instruction": instruction, "force_count": force_count,
        "brief_version": project.get("brief_version"),
        "llm_usage": dict(getattr(llm, "usage", {})),
    }
    n = len(plan.reels)
    if n == 0:
        status, msg = "analysed", plan.reason or "Not enough usable footage that fits the brief to make a reel."
    else:
        status = "plan_ready"
        msg = f"{n} reel{'s' if n != 1 else ''} planned" + (
            f" (you asked for {plan.requested})" if plan.requested and plan.requested != n else "")
    supa.update("video_projects", {"id": project["id"]},
                {"plan": summary, "plan_approved_at": None, "status": status, "status_message": msg})
