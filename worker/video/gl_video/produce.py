"""Job handlers: render one reel, export a project (ZIP + usage report)."""

from __future__ import annotations

import csv
import io
import json
import logging
import os
import re
import tempfile
import zipfile
from datetime import datetime, timezone

from . import (
    background as backgrounds,
)
from . import (
    brand,
    captions,
    editor,
    look,
    music,
    orient,
    planner,
    render,
    styles,
    textstyle,
)
from .media import MediaError

log = logging.getLogger("gl_video")
DERIVED = "video-derived"
ORIGINALS = "video-originals"
MUSIC = "video-music"
BRAND = "video-brand"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _slug(text: str, fallback: str = "reel") -> str:
    s = re.sub(r"[^A-Za-z0-9]+", "-", text or "").strip("-")[:60]
    return s or fallback


def _source(supa, asset: dict) -> tuple[str, bool]:
    """Best available source: the original, or the preview once the
    original has been deleted after its retention period."""
    if asset.get("storage_path") and not asset.get("original_deleted_at"):
        return supa.signed_url(ORIGINALS, asset["storage_path"], 6 * 3600), False
    if asset.get("proxy_path"):
        return supa.signed_url(DERIVED, asset["proxy_path"], 6 * 3600), True
    raise MediaError(f"The footage for {asset.get('original_filename', 'a shot')} is no longer available.")


def shot_text(i: int, count: int, own: str, hook: str, cta: str) -> tuple[str | None, str]:
    """The line shown over shot i and where: the shot's own line (story
    reels), else the opening line over the first shot and the call to action
    over the last. The call to action always sits at the bottom."""
    own, hook, cta = own.strip(), hook.strip(), cta.strip()
    last = i == count - 1 and i > 0
    if own:
        return own, "bottom" if last and own == cta else "top"
    if i == 0 and hook:
        return hook, "top"
    if i == count - 1 and cta:
        return cta, "bottom"
    return None, "top"


def handle_render(job) -> None:
    supa = job.supa
    reel = supa.select_one("video_reels", {"id": job.row["reel_id"]})
    if not reel:
        return
    version = int((job.row.get("payload") or {}).get("version") or reel["version"])
    if reel["version"] != version:
        return  # superseded by a newer request; that job makes it
    project = supa.select_one("video_projects", {"id": reel["project_id"]})
    decisions = supa.select_many("video_edit_decisions", {"reel_id": f"eq.{reel['id']}", "order": "position"})
    if not decisions:
        raise MediaError("This reel has no shots. Add some to the plan first.")
    supa.update("video_reels", {"id": reel["id"]}, {"status": "rendering", "error": None})

    asset_ids = sorted({d["asset_id"] for d in decisions})
    assets = {a["id"]: a for a in supa.select_many(
        "video_assets", {"id": f"in.({','.join(asset_ids)})"},
        "id,original_filename,storage_path,proxy_path,original_deleted_at,width,height,has_audio,metadata,duration_s,"
        "transcript,transcribed_at,upright_turn",
    )}
    settings = reel.get("settings") or {}
    preset = style_for(supa, project, settings)
    recipe = styles.recipe(preset) if styles.has_recipe(preset) else None
    reel_look = look.resolve_look(preset, settings.get("look"))
    track, beat_sync, volume = _music_for(supa, project, settings)
    cap_on, cap_style = _captions_for(project, settings, recipe)
    show_text = bool(settings.get("show_text"))
    story = show_text and settings.get("text_mode") == "story"
    hook = (settings.get("hook_text") or "").strip() if show_text else ""
    cta = (settings.get("cta_text") or "").strip() if show_text else ""

    job.progress(3, "Getting the footage", force=True)
    shots: list[render.Shot] = []
    from_preview = set()
    sources: dict[str, tuple[str, bool]] = {}
    for i, d in enumerate(decisions):
        a = assets.get(d["asset_id"])
        if not a:
            raise MediaError("A shot's footage was deleted. Remove it from the reel and try again.")
        if a["id"] not in sources:
            sources[a["id"]] = _source(supa, a)
        src, is_preview = sources[a["id"]]
        if is_preview:
            from_preview.add(a.get("original_filename") or a["id"])
        start, end = float(d["src_start_s"]), float(d["src_end_s"])
        rotation = orient.normalise(a.get("upright_turn"))
        crop = d.get("crop") or {}
        stale = crop.get("auto") and orient.normalise(crop.get("rot")) != rotation
        if "cx0" not in crop or stale:
            # Track on the preview: same framing as the original, much faster.
            track_src = supa.signed_url(DERIVED, a["proxy_path"]) if a.get("proxy_path") else src
            crop = render.track_subject(track_src, start, end - start, rotation)
            supa.update("video_edit_decisions", {"id": d["id"]}, {"crop": crop})
        own = str((d.get("text_overlay") or {}).get("text") or "") if story else ""
        text, pos = shot_text(i, len(decisions), own, hook, cta)
        meta = a.get("metadata") or {}
        src_w, src_h = orient.display_size(int(a.get("width") or 1920), int(a.get("height") or 1080), rotation)
        bg = backgrounds.clean(d.get("background"))
        matte_url = bg_image = ""
        if bg:
            job.progress(5, f"Cutting out the background on shot {i + 1}", force=True)
            try:
                m = backgrounds.ensure_matte(supa, d, a, project)
            except Exception as err:
                raise MediaError(f"Couldn't cut out the background on shot {i + 1}: {err}") from err
            if (d.get("background") or {}).get("matte", {}).get("key") != m["key"]:
                fresh = dict(d.get("background") or {})
                fresh["matte"] = {**(fresh.get("matte") or {}), "key": m["key"], "path": m["path"]}
                supa.update("video_edit_decisions", {"id": d["id"]}, {"background": fresh})
            matte_url = supa.signed_url(DERIVED, m["path"])
            if bg["mode"] == "image":
                bg_image = supa.signed_url(backgrounds.BRAND, bg["image_path"])
        shots.append(render.Shot(
            background=bg, matte=matte_url, bg_image=bg_image,
            src=src, start_s=start, end_s=end, src_w=src_w, src_h=src_h, rotation=rotation,
            is_hdr=bool(meta.get("is_hdr")) and not is_preview,  # previews are already SDR
            has_audio=bool(a.get("has_audio")),
            crop=crop, enhance=d.get("enhance") or {}, audio=d.get("audio") or {},
            text=text, text_pos=pos,
            text_style={**textstyle.clean(settings.get("text_style")),
                        **textstyle.clean((d.get("text_overlay") or {}).get("style"))},
            tail_s=max(0.0, float(a.get("duration_s") or end) - end),
            asset_id=a["id"],
        ))

    bed = None
    if track:
        bed = music.MusicBed(src=supa.signed_url(MUSIC, track["storage_path"]),
                             start_s=float(track.get("start_s") or 0), volume=volume)
        if beat_sync:
            beats = [float(b) - bed.start_s for b in (track.get("beats") or []) if float(b) >= bed.start_s]
            shots = music.fit_shots_to_beats(shots, beats, [bool(d.get("locked")) for d in decisions])

    cap_job = None
    if cap_on:
        cap_job = render.CaptionJob(transcripts=_transcripts(job, assets, decisions), style=cap_style,
                                    text=textstyle.clean(settings.get("caption_text")))

    with tempfile.TemporaryDirectory() as tmp:
        reel_brand = _brand_for(supa, project, settings, tmp)
        if recipe and recipe["font"] and (reel_brand is None or reel_brand.font == "classic"):
            # The style's font, unless the client's brand kit has its own.
            if reel_brand is None:
                reel_brand = brand.Brand(font=recipe["font"])
            else:
                reel_brand.font = recipe["font"]
        out = os.path.join(tmp, "reel.mp4")
        duration = render.render_reel(
            shots, reel.get("aspect_ratio") or "9:16", out,
            on_progress=lambda f, m: job.progress(5 + int(f * 85), m),
            look=reel_look,
            music=bed,
            captions=cap_job,
            brand=reel_brand,
        )
        cover = os.path.join(tmp, "cover.jpg")
        render.poster(out, cover, at=min(0.6, duration / 2))

        # Someone changed the reel while we worked → don't publish a stale cut.
        latest = supa.select_one("video_reels", {"id": reel["id"]}, "version,render_path,thumbnail_path,captions_path")
        if not latest or latest["version"] != version:
            return

        job.progress(93, "Saving", force=True)
        base = f"{project['client_id']}/{project['id']}/reels/{reel['id']}/v{version}"
        supa.upload_file(DERIVED, f"{base}.mp4", out, "video/mp4")
        supa.upload_file(DERIVED, f"{base}.jpg", cover, "image/jpeg")
        srt_path = None
        if cap_job and cap_job.lines:
            srt = os.path.join(tmp, "captions.srt")
            with open(srt, "w", encoding="utf-8") as fh:
                fh.write(captions.to_srt(cap_job.lines))
            srt_path = f"{base}.srt"
            supa.upload_file(DERIVED, srt_path, srt, "application/x-subrip")

    old = [p for p in (latest.get("render_path"), latest.get("thumbnail_path"), latest.get("captions_path"))
           if p and not p.startswith(base)]
    settings = dict(settings)
    settings["made_from_preview"] = sorted(from_preview)
    settings["look_used"] = reel_look.as_dict()
    settings["music_used"] = ({"track_id": track["id"], "title": track["title"], "beat_sync": beat_sync,
                               "volume": volume} if track else None)
    settings["branding_used"] = reel_brand.summary() if reel_brand else None
    lines = cap_job.lines if cap_job else []
    settings["captions_used"] = {"style": cap_style, "lines": len(lines)} if cap_job else None
    settings["caption_lines"] = [
        {"start": ln.start, "end": ln.end, "text": ln.text, "asset_id": ln.asset_id,
         "src_start": ln.src_start, "src_end": ln.src_end} for ln in lines[:400]]
    supa.update("video_reels", {"id": reel["id"]}, {
        "captions_path": srt_path,
        "status": "ready", "error": None, "render_path": f"{base}.mp4", "thumbnail_path": f"{base}.jpg",
        "duration_s": duration, "rendered_at": now_iso(), "rendered_version": version, "settings": settings,
    })
    if old:
        try:
            supa.remove(DERIVED, old)
        except Exception as err:  # noqa: BLE001 — leftovers are harmless; never fail a good render
            log.warning("couldn't remove old render files: %s", err)


def _brand_for(supa, project: dict, settings: dict, tmp: str) -> brand.Brand | None:
    """The client's brand kit, when branding is on for this reel (its own
    choice in settings.branding, else the project's). The logo is fetched
    into `tmp`; a missing logo file just means no logo, never a failed render."""
    own = settings.get("branding") if isinstance(settings.get("branding"), dict) else {}
    if not bool(own.get("enabled", project.get("branding", True))):
        return None
    kit = supa.select_one("video_brand_kits", {"client_id": project["client_id"]})
    if not kit:
        return None
    logo = None
    if kit.get("logo_path"):
        ext = os.path.splitext(kit["logo_path"])[1].lower() or ".png"
        logo = os.path.join(tmp, f"brand-logo{ext}")
        try:
            supa.download(BRAND, kit["logo_path"], logo)
        except Exception as err:  # noqa: BLE001
            log.warning("couldn't fetch the brand logo: %s", err)
            logo = None
    return brand.resolve_brand(kit, logo)


def _captions_for(project: dict, settings: dict, recipe: dict | None = None) -> tuple[bool, str]:
    """The reel's own captions choice (settings.captions), else the style's
    recipe (a style that uses captions turns them on), else the project's."""
    own = settings.get("captions") if isinstance(settings.get("captions"), dict) else {}
    from_style = (recipe or {}).get("caption_style")
    on = bool(own.get("enabled", True if from_style else project.get("captions", False)))
    style = own.get("style") or from_style or project.get("caption_style") or "bold"
    return on, style if style in captions.STYLES else "bold"


def style_for(supa, project: dict, settings: dict) -> dict | None:
    """The reel's own style (settings.style_id), else the project's."""
    sid = settings.get("style_id") or project.get("style_preset_id")
    if not sid:
        return None
    p = supa.select_one("video_style_presets", {"id": sid})
    if p and p.get("name") == "Let AI choose":
        return None
    return p


def _transcripts(job, assets: dict[str, dict], decisions: list[dict]) -> dict[str, dict]:
    """Transcripts for the files this reel uses with sound, transcribing any
    not done yet (and saving them, so it only happens once)."""
    out = {}
    need = {d["asset_id"] for d in decisions if (d.get("audio") or {}).get("keep", True)}
    for aid in sorted(need):
        a = assets.get(aid)
        if not a or not a.get("has_audio"):
            continue
        if a.get("transcript") is not None:
            out[aid] = a["transcript"]
            continue
        job.progress(4, f"Listening to {a.get('original_filename') or 'the footage'}", force=True)
        out[aid] = _transcribe_asset(job.supa, a)
    return out


def _transcribe_asset(supa, a: dict) -> dict:
    src = supa.signed_url(DERIVED, a["proxy_path"]) if a.get("proxy_path") else _source(supa, a)[0]
    t = captions.transcribe(src)
    supa.update("video_assets", {"id": a["id"]}, {"transcript": t, "transcribed_at": now_iso()})
    return t


def handle_transcribe(job) -> None:
    supa = job.supa
    a = supa.select_one("video_assets", {"id": job.row["asset_id"]},
                        "id,original_filename,storage_path,proxy_path,original_deleted_at,has_audio,transcript")
    if not a or not a.get("has_audio") or a.get("transcript") is not None:
        return
    job.progress(10, "Listening for speech", force=True)
    _transcribe_asset(supa, a)


def _music_for(supa, project: dict, settings: dict) -> tuple[dict | None, bool, float]:
    """The reel's music: its own choice (settings.music) or the project's.
    Only a ready track from the house library or this client is used."""
    own = settings.get("music")
    track_id = own.get("track_id") if isinstance(own, dict) and "track_id" in own else project.get("music_track_id")
    o = own if isinstance(own, dict) else {}
    beat_sync = bool(o.get("beat_sync", project.get("beat_sync", True)))
    try:
        volume = float(o.get("volume", project.get("music_volume", 0.8)))
    except (TypeError, ValueError):
        volume = 0.8
    volume = min(1.5, max(0.0, volume))
    if not track_id:
        return None, beat_sync, volume
    t = supa.select_one("video_music_tracks", {"id": track_id})
    if not t or t.get("status") != "ready" or not t.get("active", True):
        return None, beat_sync, volume
    if t.get("client_id") not in (None, project.get("client_id")):
        return None, beat_sync, volume
    return t, beat_sync, volume


def _music_report(supa, used: dict | None) -> dict | None:
    """Track + licence note for the export, so it's clear what music was used."""
    if not used:
        return None
    t = supa.select_one("video_music_tracks", {"id": used.get("track_id")}) if used.get("track_id") else None
    return {"title": used.get("title"), "artist": (t or {}).get("artist") or "",
            "licence": (t or {}).get("rights_note") or "", "cut_to_beat": bool(used.get("beat_sync"))}


def handle_music(job) -> None:
    """Read a new track's length, tempo and beats."""
    supa = job.supa
    track_id = (job.row.get("payload") or {}).get("track_id")
    t = supa.select_one("video_music_tracks", {"id": track_id}) if track_id else None
    if not t:
        return
    job.progress(10, "Listening to the track", force=True)
    try:
        info = music.analyse(supa.signed_url(MUSIC, t["storage_path"]))
    except Exception as err:
        last = int(job.row.get("attempts") or 1) >= int(job.row.get("max_attempts") or 3)
        if isinstance(err, MediaError) or last:
            supa.update("video_music_tracks", {"id": t["id"]}, {"status": "failed", "error": str(err)[:300]})
        raise
    if len(info.beats) < 8:
        msg = "No steady beat found in this track. It can still be used, without cutting to the beat."
    else:
        msg = None
    supa.update("video_music_tracks", {"id": t["id"]}, {
        "status": "ready", "error": msg, "duration_s": info.duration_s, "bpm": info.bpm,
        "beats": info.beats, "start_s": info.start_s,
    })


def _usage_csv(reels: list[dict], decisions: list[dict], assets: dict[str, dict]) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["reel", "shot", "source file", "from (s)", "to (s)", "length (s)", "fixes"])
    by_reel: dict[str, list[dict]] = {}
    for d in decisions:
        by_reel.setdefault(d["reel_id"], []).append(d)
    for r in reels:
        for d in sorted(by_reel.get(r["id"], []), key=lambda x: x["position"]):
            a = assets.get(d["asset_id"]) or {}
            s, e = float(d["src_start_s"]), float(d["src_end_s"])
            w.writerow([r["title"], d["position"] + 1, a.get("original_filename", ""), f"{s:.2f}", f"{e:.2f}",
                        f"{e - s:.2f}", " ".join(k for k, v in (d.get("enhance") or {}).items() if v)])
    return buf.getvalue()


def handle_export(job) -> None:
    supa = job.supa
    project = supa.select_one("video_projects", {"id": job.row["project_id"]})
    if not project:
        return
    for _attempt in range(2):  # a reel finishing mid-export → build once more
        reels = [r for r in supa.select_many("video_reels", {"project_id": f"eq.{project['id']}",
                                                             "order": "position"})
                 if r.get("status") == "ready" and r.get("render_path")]
        if not reels:
            return
        stamp = max(r.get("rendered_at") or "" for r in reels)
        decisions = supa.select_many("video_edit_decisions",
                                     {"reel_id": f"in.({','.join(r['id'] for r in reels)})"})
        asset_ids = sorted({d["asset_id"] for d in decisions})
        assets = {a["id"]: a for a in supa.select_many(
            "video_assets", {"id": f"in.({','.join(asset_ids)})"}, "id,original_filename,duration_s")} \
            if asset_ids else {}

        with tempfile.TemporaryDirectory() as tmp:
            zpath = os.path.join(tmp, "reels.zip")
            with zipfile.ZipFile(zpath, "w") as z:
                for i, r in enumerate(reels):
                    job.progress(5 + int(80 * i / len(reels)), f"Adding {r['title']}")
                    local = os.path.join(tmp, f"{i}.mp4")
                    supa.download(DERIVED, r["render_path"], local)
                    z.write(local, f"{i + 1:02d} - {_slug(r['title'])}.mp4", compress_type=zipfile.ZIP_STORED)
                    os.remove(local)
                    if r.get("captions_path"):
                        srt = os.path.join(tmp, f"{i}.srt")
                        supa.download(DERIVED, r["captions_path"], srt)
                        z.write(srt, f"{i + 1:02d} - {_slug(r['title'])}.srt", compress_type=zipfile.ZIP_DEFLATED)
                        os.remove(srt)
                z.writestr("footage-usage.csv", _usage_csv(reels, decisions, assets),
                           compress_type=zipfile.ZIP_DEFLATED)
                report = {
                    "project": project.get("name"),
                    "generated_at": now_iso(),
                    "reels": [{"title": r["title"], "theme": r.get("theme"), "purpose": r.get("purpose"),
                               "duration_s": r.get("duration_s"), "aspect_ratio": r.get("aspect_ratio"),
                               "music": _music_report(supa, (r.get("settings") or {}).get("music_used")),
                               "branding": (r.get("settings") or {}).get("branding_used")}
                              for r in reels],
                    "analysis": {k: (project.get("analysis") or {}).get(k)
                                 for k in ("stats", "missing", "excluded_reasons")},
                    "plan": {k: (project.get("plan") or {}).get(k) for k in ("requested", "planned", "reason")},
                }
                z.writestr("project-report.json", json.dumps(report, indent=2, ensure_ascii=False),
                           compress_type=zipfile.ZIP_DEFLATED)
            job.progress(90, "Saving the ZIP", force=True)
            path = f"{project['client_id']}/{project['id']}/export/{_slug(project.get('name') or 'reels', 'reels')}.zip"
            supa.upload_file(DERIVED, path, zpath, "application/zip")

        latest = [r for r in supa.select_many("video_reels", {"project_id": f"eq.{project['id']}"},
                                              "id,status,rendered_at") if r.get("status") == "ready"]
        if max((r.get("rendered_at") or "" for r in latest), default="") == stamp and len(latest) == len(reels):
            break
    supa.update("video_projects", {"id": project["id"]}, {"export_path": path, "export_at": now_iso()})


def handle_edit(job) -> None:
    """Apply a natural-language instruction to one reel, then re-make it."""
    from . import pipeline  # late import: pipeline imports this module's siblings

    supa = job.supa
    reel = supa.select_one("video_reels", {"id": job.row["reel_id"]})
    if not reel:
        return
    payload = job.row.get("payload") or {}
    instruction = str(payload.get("instruction") or "").strip()
    project = supa.select_one("video_projects", {"id": reel["project_id"]})
    new_style = None
    if payload.get("style_id"):
        # "Use this style for this reel": rebuild it to the style's recipe.
        new_style = supa.select_one("video_style_presets", {"id": payload["style_id"]})
        if not new_style:
            raise MediaError("That style no longer exists. Pick another one.")
        instruction = (f"Restyle this reel as \"{new_style['name']}\": rebuild it to that style's story beats, "
                       "pace and hook formula, and rewrite the opening line, every shot's on-screen text, the "
                       "call to action and the post caption to match it. Keep the strongest footage. "
                       + instruction).strip()
    if not instruction:
        return
    llm = pipeline.PLAN_LLM_FACTORY()
    job.progress(10, "Reading your request", force=True)

    current = supa.select_many("video_edit_decisions", {"reel_id": f"eq.{reel['id']}", "order": "position"})
    seg_ids = [d["segment_id"] for d in current if d.get("segment_id")]
    assets = supa.select_many("video_assets", {"project_id": f"eq.{project['id']}", "archived": "is.false"},
                              "id,analysed_at,exclude_from_ai")
    eligible = [a["id"] for a in assets if a.get("analysed_at") and not a.get("exclude_from_ai")]
    segments: list[dict] = []
    for i in range(0, len(eligible), 50):
        segments += supa.select_many(
            "video_segments", {"asset_id": f"in.({','.join(eligible[i:i + 50])})"},
            "id,asset_id,start_s,end_s,description,shot_type,fixable,score_technical,score_interest,usable",
        )
    segs = {s["id"]: s for s in segments}
    matches = {m["segment_id"]: m for m in supa.select_many(
        "video_segment_matches", {"project_id": f"eq.{project['id']}"},
        "segment_id,score_relevance,score_brand,score_similarity,matched_must_have,category,avoid_hit",
    )}
    # Moments not already in this reel (nor, without reuse, in another reel).
    taken = set(seg_ids)
    if not project.get("allow_reuse"):
        others = [r["id"] for r in supa.select_many("video_reels", {"project_id": f"eq.{project['id']}"}, "id")
                  if r["id"] != reel["id"]]
        if others:
            taken |= {d["segment_id"] for d in supa.select_many(
                "video_edit_decisions", {"reel_id": f"in.({','.join(others)})"}, "segment_id") if d.get("segment_id")}
    cands = [c for c in planner.candidates(segments, matches) if c["id"] not in taken][:120]

    settings_row = supa.select_one("video_client_settings", {"client_id": project["client_id"]}) or {}
    job.progress(30, "Re-cutting the reel", force=True)
    preset = new_style or style_for(supa, project, reel.get("settings") or {})
    current_look = look.resolve_look(preset, None if new_style else (reel.get("settings") or {}).get("look"))
    result = editor.edit_reel(llm, reel, current, segs, cands, instruction,
                              keep_audio=bool(settings_row.get("keep_natural_audio", True)),
                              current_look=current_look, style=preset)

    latest = supa.select_one("video_reels", {"id": reel["id"]}, "version")
    if not latest or latest["version"] != reel["version"]:
        raise MediaError("The reel was changed while the AI was working. Send the request again.")

    keep_cols = ("id", "reel_id", "position", "segment_id", "asset_id", "src_start_s", "src_end_s", "crop",
                 "audio", "transition", "text_overlay", "enhance", "locked", "background")
    rows = []
    for r in result.rows:
        row = {k: r[k] for k in keep_cols if k in r}
        row["reel_id"] = reel["id"]
        for k, default in (("crop", {}), ("audio", {}), ("transition", {}), ("enhance", {}), ("locked", False),
                           ("text_overlay", None), ("segment_id", None), ("background", {})):
            row.setdefault(k, default)
        rows.append(row)
    with_id = [r for r in rows if r.get("id")]
    without_id = [r for r in rows if not r.get("id")]
    supa.delete("video_edit_decisions", {"reel_id": f"eq.{reel['id']}"})
    if with_id:
        supa.insert("video_edit_decisions", with_id)
    if without_id:
        supa.insert("video_edit_decisions", without_id)

    settings = dict(reel.get("settings") or {})
    settings.update({"hook_text": result.hook_text, "cta_text": result.cta_text,
                     "post_caption": result.post_caption, "hashtags": result.hashtags or [],
                     "last_instruction": instruction, "last_edit_summary": result.summary})
    if new_style:
        mode = styles.text_mode(new_style)
        settings.update({"style_id": new_style["id"], "style": new_style["name"], "text_mode": mode,
                         "show_text": mode != "none" and styles.has_recipe(new_style)})
        settings.pop("look", None)  # the new style's look, not the old reel's tweaks
    if result.grade or result.transition:
        override = dict(settings.get("look") or {})
        if result.grade:
            override["grade"] = result.grade
        if result.transition:
            override["transition"] = result.transition
        settings["look"] = override
    values = {"settings": settings, "version": reel["version"] + 1, "status": "planned", "error": None,
              "duration_s": round(sum(r["src_end_s"] - r["src_start_s"] for r in rows), 2)}
    if result.target:
        values["target_duration_s"] = result.target
    supa.update("video_reels", {"id": reel["id"]}, values)
    supa.insert("video_feedback", [{
        "client_id": project["client_id"], "project_id": project["id"], "reel_id": reel["id"],
        "action": "instruction", "feedback_type": "ai_edit",
        "detail": {"instruction": instruction, "summary": result.summary},
    }])
    job.progress(95, "Queuing the new cut", force=True)
    supa.rpc("video_enqueue_render", {"p_reel": reel["id"]})
    supa.update("video_projects", {"id": project["id"]},
                {"status": "generating", "status_message": "Making your reels"})
